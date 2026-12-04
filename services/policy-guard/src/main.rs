//! Policy Guard binary: health endpoint plus the mTLS `PolicyGuard` gRPC server.

use std::net::SocketAddr;
use std::sync::Arc;

use policy_guard::api::{run_resignal_loop, Deps, Guard};
use policy_guard::clients::{check_peers, GrpcClients};
use policy_guard::clients::{TemporalSignals, TemporalTlsMaterial};
use policy_guard::config::{
    check_gate_mode_in_production, check_oidc_https_in_production, check_payload_key_in_production,
    Config, APPROVAL_TTL_SECS, KEY_PUSH_BACKOFF_MAX, KEY_PUSH_BACKOFF_MIN, KEY_PUSH_INTERVAL,
    TLS_ENV_PREFIX,
};
use policy_guard::oidc::{JwksVerifier, OidcConfig, StepUp};
use policy_guard::store::Store;
use policy_guard::sweep::run_sweep_loop;
use policy_guard::token::{load_root_key, run_push_loop, Keyring, SharedKeyring};
use service_kit::mtls::MtlsConfig;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "policy-guard";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4200;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4201;
/// Production marker: a plaintext gRPC peer refuses to start when this is `production`.
const NODE_ENV: &str = "NODE_ENV";

/// Whether the stack is marked as production (`NODE_ENV=production`).
fn is_production() -> bool {
    std::env::var(NODE_ENV).as_deref() == Ok("production")
}

/// Every outbound gRPC peer as `(setting, url)`; only `COMPUTER_KEYS_URL` may be unset.
fn grpc_peers(cfg: &Config) -> [(&'static str, Option<&str>); 7] {
    [
        ("PRINCIPALS_URL", Some(cfg.principals_url.as_str())),
        ("TOOL_RISK_URL", Some(cfg.tool_risk_url.as_str())),
        ("EXECUTOR_URL", Some(cfg.executor_url.as_str())),
        ("INTENT_JUDGE_URL", Some(cfg.intent_judge_url.as_str())),
        ("USER_DIRECTORY_URL", Some(cfg.user_directory_url.as_str())),
        ("EGRESS_KEYS_URL", Some(cfg.egress_keys_url.as_str())),
        ("COMPUTER_KEYS_URL", cfg.computer_keys_url.as_deref()),
    ]
}

/// Connects to the Temporal frontend: with mTLS when `TEMPORAL_TLS_*` is set (an `http://`
/// address is then refused), in plaintext otherwise.
fn connect_temporal(cfg: &Config) -> Result<TemporalSignals, Box<dyn std::error::Error>> {
    let (address, namespace) = (&cfg.temporal_address, &cfg.temporal_namespace);
    let signals = match &cfg.temporal_tls {
        None => {
            tracing::warn!(
                "TEMPORAL_TLS_* is unset; the Temporal frontend connection is plaintext"
            );
            TemporalSignals::connect(address, namespace)?
        }
        Some(tls) => {
            let material = TemporalTlsMaterial::read(tls)?;
            TemporalSignals::connect_tls(address, namespace, &material)?
        }
    };
    let Some(key) = &cfg.temporal_payload_key else {
        tracing::warn!("TEMPORAL_PAYLOAD_KEY is unset; the approvalResolved signal is plain JSON");
        return Ok(signals);
    };
    Ok(signals.with_payload_key(key.clone()))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // First: every TLS config below, and tonic, take the process default provider.
    service_kit::tls_provider::install_default()?;
    service_kit::init_tracing_from_env(SERVICE_NAME);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    let cfg = Config::from_env()?;
    check_gate_mode_in_production(is_production(), |k| std::env::var(k).ok())?;
    check_oidc_https_in_production(is_production(), |k| std::env::var(k).ok())?;
    check_payload_key_in_production(is_production(), |k| std::env::var(k).ok())?;
    tracing::info!(
        gate_mode = cfg.gate_mode.as_str(),
        vm_gate_mode = cfg.vm_gate_mode.as_str(),
        "destination gate mode"
    );
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;
    check_peers(&grpc_peers(&cfg), is_production())?;
    let keyring = SharedKeyring::new(Keyring::load_dir(&cfg.signing_key_dir)?);
    let keyset_root = if let Some(dir) = &cfg.keyset_root_key_dir {
        Some(Arc::new(load_root_key(dir)?))
    } else {
        tracing::warn!(
            "GUARD_KEYSET_ROOT_KEY_DIR is unset; key sets are pushed unsigned and VM daemons will refuse them"
        );
        None
    };

    let deps = Arc::new(Deps {
        store: Store::connect(&cfg.database_url).await?,
        principals: Arc::new(GrpcClients::connect(&cfg.principals_url, &tls)?),
        tool_risk: Arc::new(GrpcClients::connect(&cfg.tool_risk_url, &tls)?),
        executor: Arc::new(GrpcClients::connect(&cfg.executor_url, &tls)?),
        judge: Arc::new(
            GrpcClients::connect(&cfg.intent_judge_url, &tls)?
                .with_judge_timeout(cfg.intent_judge_timeout),
        ),
        keyring: keyring.clone(),
        approval_ttl_secs: APPROVAL_TTL_SECS,
        computer_decision_ttl_secs: cfg.computer_decision_ttl_secs,
        sub_agent_max_concurrent: cfg.sub_agent_max_concurrent,
        sub_agent_max_depth: cfg.sub_agent_max_depth,
        sub_agent_max_total: cfg.sub_agent_max_total,
        gate_mode: cfg.gate_mode,
        vm_gate_mode: cfg.vm_gate_mode,
        routine_grant_mode: cfg.routine_grant_mode,
        vm_gate_report: policy_guard::api::report_gate_mode::GateReport::default(),
        oidc: Arc::new(JwksVerifier::new(OidcConfig {
            issuer: cfg.oidc_issuer.clone(),
            audience: cfg.oidc_audience.clone(),
            jwks_url: cfg.oidc_jwks_url.clone(),
        })?),
        step_up: StepUp {
            acr: cfg.step_up_acr.clone(),
            max_age_secs: cfg.step_up_max_age_secs,
        },
        users: Arc::new(GrpcClients::connect(&cfg.user_directory_url, &tls)?),
        signals: Arc::new(connect_temporal(&cfg)?),
    });
    tokio::spawn(run_resignal_loop(deps.clone()));
    tokio::spawn(run_sweep_loop(deps.store.clone()));
    let keys_client = Arc::new(GrpcClients::connect(&cfg.egress_keys_url, &tls)?);
    tokio::spawn(run_push_loop(
        "egress-proxy",
        keys_client,
        keyring.clone(),
        keyset_root.clone(),
        cfg.signing_key_dir.clone(),
        KEY_PUSH_INTERVAL,
        (KEY_PUSH_BACKOFF_MIN, KEY_PUSH_BACKOFF_MAX),
    ));
    if let Some(url) = &cfg.computer_keys_url {
        tokio::spawn(run_push_loop(
            "computer-runtime",
            Arc::new(GrpcClients::connect(url, &tls)?),
            keyring,
            keyset_root,
            cfg.signing_key_dir.clone(),
            KEY_PUSH_INTERVAL,
            (KEY_PUSH_BACKOFF_MIN, KEY_PUSH_BACKOFF_MAX),
        ));
    } else {
        tracing::warn!(
            "COMPUTER_KEYS_URL is unset; computer-runtime gets no keys and refuses computer and file actions"
        );
    }

    let health = tokio::spawn(service_kit::serve(
        SocketAddr::from(([0, 0, 0, 0], port)),
        service_kit::health_router(SERVICE_NAME),
        service_kit::shutdown_signal(),
    ));
    let grpc = tonic::transport::Server::builder()
        .tls_config(tls.server_tls())?
        .add_service(Guard::new(deps).into_server())
        .serve_with_shutdown(
            SocketAddr::from(([0, 0, 0, 0], grpc_port)),
            service_kit::shutdown_signal(),
        );
    grpc.await?;
    health.await??;
    Ok(())
}
