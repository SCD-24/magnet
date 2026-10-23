//! VM daemon binary: health endpoint and, when mTLS material is configured, the `Desktop` and
//! `KeyDistribution` gRPC server. Without `VM_DAEMON_TLS_*` the gRPC surface is not exposed at
//! all (fail closed).

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use exec_token::ED25519_PUBLIC_KEY_LEN;
use service_kit::mtls::MtlsConfig;
use tonic::transport::Channel;
use vm_daemon::api::{DesktopService, TLS_ENV_PREFIX};
use vm_daemon::desktop::{DesktopConfig, DesktopManager};
use vm_daemon::host::SystemHost;
use vm_daemon::keys::{load_root, RootedKeyPublisher, TrustedKeys, KEY_SET_ROOT_PATH};
use vm_daemon::sync::{self, SyncConfig};
use vm_daemon::token::Ledger;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "vm-daemon";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4230;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4231;
/// TLS server name of the Computer Runtime when `VM_DAEMON_SYNC_TLS_DOMAIN` is not set.
const DEFAULT_SYNC_TLS_DOMAIN: &str = "computer-runtime";
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);

    let health = tokio::spawn(service_kit::serve(
        SocketAddr::from(([0, 0, 0, 0], port)),
        service_kit::health_router(SERVICE_NAME),
        shutdown(),
    ));
    if let Ok(tls) = MtlsConfig::from_env(TLS_ENV_PREFIX) {
        match sync_from_env(&tls) {
            Ok(Some((cfg, channel))) => {
                tokio::spawn(vm_daemon::sync::serve(cfg, channel, shutdown()));
            }
            Ok(None) => tracing::warn!("VM_DAEMON_SYNC_URL not set: /shared sync disabled"),
            Err(e) => tracing::error!(error = %e, "invalid /shared sync settings: sync disabled"),
        }
        let manager = Arc::new(DesktopManager::new(
            Arc::new(SystemHost),
            DesktopConfig::default(),
        ));
        let keys = Arc::new(TrustedKeys::new(trusted_root()));
        let desktop = DesktopService::new(manager, keys.clone(), Arc::new(Ledger::new()));
        tonic::transport::Server::builder()
            .tls_config(tls.server_tls())?
            .add_service(desktop.into_server())
            .add_service(RootedKeyPublisher::new(keys).into_server())
            .serve_with_shutdown(SocketAddr::from(([0, 0, 0, 0], grpc_port)), shutdown())
            .await?;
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

/// Settings of the `/shared` sync from the environment, `None` when it is not configured:
/// `VM_DAEMON_SYNC_URL` (gRPC URL of the Computer Runtime), `VM_DAEMON_USER_ID`,
/// `VM_DAEMON_VM_ID`, and optionally `VM_DAEMON_SYNC_TLS_DOMAIN` (default `computer-runtime`),
/// `VM_DAEMON_SYNC_CURSOR` (default `/var/lib/magnet/shared.cursor`) and
/// `VM_DAEMON_SYNC_AGENT_ID` (agent used for pulls and unattributed writes).
fn sync_from_env(
    tls: &MtlsConfig,
) -> Result<Option<(SyncConfig, Channel)>, Box<dyn std::error::Error>> {
    let Ok(url) = std::env::var("VM_DAEMON_SYNC_URL") else {
        return Ok(None);
    };
    let need = |key: &str| std::env::var(key).map_err(|_| format!("{key} is not set"));
    let mut cfg = SyncConfig::new(need("VM_DAEMON_USER_ID")?, need("VM_DAEMON_VM_ID")?);
    if let Ok(path) = std::env::var("VM_DAEMON_SYNC_CURSOR") {
        cfg.cursor_path = path.into();
    }
    cfg.default_agent = std::env::var("VM_DAEMON_SYNC_AGENT_ID").ok();
    let domain = std::env::var("VM_DAEMON_SYNC_TLS_DOMAIN")
        .unwrap_or_else(|_| DEFAULT_SYNC_TLS_DOMAIN.to_string());
    let channel = sync::endpoint(url, tls.client_tls(&domain))?.connect_lazy();
    Ok(Some((cfg, channel)))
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
