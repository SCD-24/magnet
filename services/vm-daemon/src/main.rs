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
use vm_daemon::transport::{self, Transport};

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "vm-daemon";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4230;
/// Default gRPC port (tcp transport; over vsock the port is fixed, see `vm_daemon::vsock`).
const DEFAULT_GRPC_PORT: u16 = 4231;
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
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
        service_kit::health_router(SERVICE_NAME),
        shutdown(),
    ));
    vm_daemon::trust::install(&SystemHost, Path::new("/")).await;
    if transport == Transport::Vsock {
        // Fatal: a daemon without the relay port would leave it to whoever binds it first.
        transport::start_egress_relay(transport::EGRESS_PROXY_ADDR, shutdown())
            .await
            .inspect_err(|e| tracing::error!(error = %e, "egress relay not started: exiting"))?;
    }
    if let Ok(tls) = MtlsConfig::from_env(TLS_ENV_PREFIX) {
        transport::start_sync(&tls, transport, shutdown);
        let manager = Arc::new(DesktopManager::new(
            Arc::new(SystemHost),
            vm_daemon::desktop::scale_to_guest(DesktopConfig {
                transport,
                ..DesktopConfig::default()
            }),
        ));
        let keys = Arc::new(TrustedKeys::new(trusted_root()));
        let desktop = DesktopService::new(manager, keys.clone(), Arc::new(Ledger::new()));
        let grpc = tonic::transport::Server::builder()
            .tls_config(tls.server_tls())?
            .add_service(desktop.into_server())
            .add_service(RootedKeyPublisher::new(keys).into_server());
        transport::serve_grpc(grpc, transport, grpc_port, shutdown()).await?;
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

async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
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
}
