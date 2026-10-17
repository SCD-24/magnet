//! VM daemon binary: health endpoint and, when mTLS material is configured, the `Desktop` gRPC
//! server. Without `VM_DAEMON_TLS_*` the gRPC surface is not exposed at all (fail closed).

use std::net::SocketAddr;
use std::sync::Arc;

use service_kit::mtls::MtlsConfig;
use vm_daemon::api::{DesktopService, TLS_ENV_PREFIX};
use vm_daemon::desktop::{DesktopConfig, DesktopManager};
use vm_daemon::host::SystemHost;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "vm-daemon";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4230;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4231;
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
        let manager = Arc::new(DesktopManager::new(
            Arc::new(SystemHost),
            DesktopConfig::default(),
        ));
        tonic::transport::Server::builder()
            .tls_config(tls.server_tls())?
            .add_service(DesktopService::new(manager).into_server())
            .serve_with_shutdown(SocketAddr::from(([0, 0, 0, 0], grpc_port)), shutdown())
            .await?;
    } else {
        tracing::warn!("VM_DAEMON_TLS_* not set: desktop gRPC API disabled");
    }
    health.await??;
    Ok(())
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
