//! VM daemon binary: health endpoint and, when mTLS material is configured, the `Desktop` and
//! `KeyDistribution` gRPC server. Without `VM_DAEMON_TLS_*` the gRPC surface is not exposed at
//! all (fail closed). `VM_DAEMON_TRANSPORT` picks TCP or vsock (see `vm_daemon::transport`).

use std::path::Path;
use std::sync::Arc;

use exec_token::ED25519_PUBLIC_KEY_LEN;
use service_kit::mtls::MtlsConfig;
use vm_daemon::api::{DesktopService, TLS_ENV_PREFIX};
use vm_daemon::desktop::{DesktopConfig, DesktopManager};
use vm_daemon::host::SystemHost;
use vm_daemon::keys::{load_root, RootedKeyPublisher, TrustedKeys, KEY_SET_ROOT_PATH};
use vm_daemon::token::Ledger;
use vm_daemon::transparent_start;
use vm_daemon::transport::{self, Transport};

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "vm-daemon";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4230;
/// Default gRPC port (tcp transport; over vsock the port is fixed, see `vm_daemon::vsock`).
const DEFAULT_GRPC_PORT: u16 = 4231;
/// Env holding the soft size bound of one agent's safe-run scratch, in bytes.
const SAFE_SCRATCH_MAX_BYTES_ENV: &str = "VM_DAEMON_SAFE_SCRATCH_MAX_BYTES";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // First: every TLS config below, and tonic, take the process default provider.
    service_kit::tls_provider::install_default()?;
    service_kit::init_tracing_from_env(SERVICE_NAME);
    let transport = Transport::from_env()?;
    tracing::info!(?transport, "transport selected");
    // Before anything is served. Not fatal: exec and desktops work without it, and start_program
    // reads the value back and refuses.
    let port_limits = vm_daemon::desktop::raise_port_floor(
        vm_daemon::desktop::PORT_FLOOR_SYSCTL,
        vm_daemon::desktop::EPHEMERAL_RANGE_SYSCTL,
    );
    if let Err(e) = port_limits {
        tracing::error!(error = %e, "port floor not set: start_program is refused");
    }
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);

    let health = tokio::spawn(service_kit::serve(
        transport.health_addr(port),
        service_kit::health_router_checked(SERVICE_NAME, || {
            vm_daemon::sync::health::sync_health().problem()
        }),
        service_kit::shutdown_signal(),
    ));
    vm_daemon::trust::install(&SystemHost, Path::new("/")).await;
    vm_daemon::trust::install_extra(&SystemHost, Path::new("/")).await;
    if transport == Transport::Vsock {
        // Fatal: a daemon without the relay port would leave it to whoever binds it first.
        transport::start_egress_relay(transport::EGRESS_PROXY_ADDR, service_kit::shutdown_signal())
            .await
            .inspect_err(|e| tracing::error!(error = %e, "egress relay not started: exiting"))?;
    }
    let switch = std::env::var(transparent_start::TRANSPARENT_ENV).ok();
    if transparent_start::wanted(switch.as_deref(), transport) {
        // Fails open, in its own task: a failure or a hung setup command never stops the daemon.
        tokio::spawn(transparent_start::start(
            &SystemHost,
            service_kit::shutdown_signal(),
        ));
    }
    // Before the sync and any desktop: fails closed (sync off) when the disk is not verified.
    let disk = vm_daemon::shared_disk::start(&SystemHost).await;
    if let Ok(tls) = MtlsConfig::from_env(TLS_ENV_PREFIX) {
        transport::start_sync(&tls, transport, &disk, service_kit::shutdown_signal);
        let manager = Arc::new(DesktopManager::new(
            Arc::new(SystemHost),
            vm_daemon::desktop::scale_to_guest(DesktopConfig {
                transport,
                safe_scratch_max_bytes: safe_scratch_max_bytes(
                    std::env::var(SAFE_SCRATCH_MAX_BYTES_ENV).ok().as_deref(),
                ),
                ..DesktopConfig::default()
            }),
        ));
        // Before anything is served: no safe run of this daemon exists yet.
        manager.sweep_safe_runs().await;
        // Before anything is served: a verify unit that still runs is of a run this daemon lost.
        manager.stop_leftover_verify_units().await;
        let keys = Arc::new(TrustedKeys::new(trusted_root()));
        let desktop = DesktopService::new(manager, keys.clone(), Arc::new(Ledger::new()));
        let grpc = tonic::transport::Server::builder()
            .tls_config(tls.server_tls())?
            .add_service(desktop.into_server())
            .add_service(RootedKeyPublisher::new(keys).into_server());
        transport::serve_grpc(grpc, transport, grpc_port, service_kit::shutdown_signal()).await?;
    } else {
        tracing::warn!("VM_DAEMON_TLS_* not set: desktop gRPC API disabled");
    }
    health.await??;
    Ok(())
}

/// The key-set root key baked into the image; `None` (every agent input refused) when missing.
fn trusted_root() -> Option<[u8; ED25519_PUBLIC_KEY_LEN]> {
    load_root(Path::new(KEY_SET_ROOT_PATH))
        .inspect_err(|e| {
            tracing::error!(error = %e, "no key-set root key: every AgentInput will be refused");
        })
        .ok()
}

/// The scratch bound in `raw`: a positive integer, else the default.
fn safe_scratch_max_bytes(raw: Option<&str>) -> u64 {
    raw.and_then(|value| value.parse::<u64>().ok())
        .filter(|bytes| *bytes > 0)
        .unwrap_or_else(|| DesktopConfig::default().safe_scratch_max_bytes)
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn healthz_ok() {
        let res = service_kit::health_router(super::SERVICE_NAME)
            .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[test]
    fn the_scratch_bound_is_a_positive_integer_or_the_default() {
        let default = super::DesktopConfig::default().safe_scratch_max_bytes;
        assert_eq!(super::safe_scratch_max_bytes(Some("4096")), 4096);
        for raw in [
            None,
            Some(""),
            Some("0"),
            Some("-1"),
            Some("1G"),
            Some(" 5"),
        ] {
            assert_eq!(super::safe_scratch_max_bytes(raw), default, "{raw:?}");
        }
    }
}
