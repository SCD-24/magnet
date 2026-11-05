//! Policy Guard binary: health endpoint plus the mTLS `PolicyGuard` gRPC server.

use std::net::SocketAddr;
use std::sync::Arc;

use policy_guard::api::{run_resignal_loop, Deps, Guard};
use policy_guard::clients::TemporalSignals;
use policy_guard::clients::{warn_if_plaintext, GrpcClients};
use policy_guard::config::{
    Config, APPROVAL_TTL_SECS, KEY_PUSH_BACKOFF_MAX, KEY_PUSH_BACKOFF_MIN, KEY_PUSH_INTERVAL,
    TLS_ENV_PREFIX,
};
use policy_guard::oidc::{JwksVerifier, OidcConfig, StepUp};
use policy_guard::store::Store;
use policy_guard::token::{load_root_key, run_push_loop, Keyring, SharedKeyring};
use service_kit::mtls::MtlsConfig;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "policy-guard";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4200;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4201;
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    let cfg = Config::from_env()?;
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;
    warn_if_plaintext("INTENT_JUDGE_URL", &cfg.intent_judge_url);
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
        gate_mode: cfg.gate_mode,
        vm_gate_mode: cfg.vm_gate_mode,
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
        signals: Arc::new(TemporalSignals::connect(
            &cfg.temporal_address,
            &cfg.temporal_namespace,
        )?),
    });
    tokio::spawn(run_resignal_loop(deps.clone()));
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
        shutdown(),
    ));
    let grpc = tonic::transport::Server::builder()
        .tls_config(tls.server_tls())?
        .add_service(Guard::new(deps).into_server())
        .serve_with_shutdown(SocketAddr::from(([0, 0, 0, 0], grpc_port)), shutdown());
    grpc.await?;
    health.await??;
    Ok(())
}

async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
}
