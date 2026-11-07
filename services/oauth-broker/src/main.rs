//! OAuth Broker binary: health endpoint plus the mTLS `ConnectionCredentials` gRPC server.

mod grpc;
mod vault;

use std::net::SocketAddr;
use std::sync::Arc;

use service_kit::mtls::MtlsConfig;

use crate::grpc::Broker;
use crate::vault::VaultStore;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "oauth-broker";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4220;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4221;
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";
/// Prefix of the `<PREFIX>_TLS_CERT` / `_KEY` / `_BUNDLE` variables.
const TLS_ENV_PREFIX: &str = "OAUTH";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let health = tokio::spawn(service_kit::serve(
        SocketAddr::from(([0, 0, 0, 0], port)),
        service_kit::health_router(SERVICE_NAME),
        shutdown(),
    ));
    if let Some(vault) = VaultStore::from_env() {
        serve_grpc(vault).await?;
    } else {
        tracing::warn!(
            "VAULT_ADDR or VAULT_TOKEN is unset; the ConnectionCredentials gRPC server is disabled"
        );
    }
    health.await??;
    Ok(())
}

/// Serves `ConnectionCredentials` over mTLS until shutdown.
async fn serve_grpc(vault: VaultStore) -> Result<(), Box<dyn std::error::Error>> {
    let tls = MtlsConfig::from_env(TLS_ENV_PREFIX)?;
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);
    tonic::transport::Server::builder()
        .tls_config(tls.server_tls())?
        .add_service(Broker::new(Arc::new(vault)).into_server())
        .serve_with_shutdown(SocketAddr::from(([0, 0, 0, 0], grpc_port)), shutdown())
        .await?;
    Ok(())
}

async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn healthz_ok() {
        let res = service_kit::health_router(SERVICE_NAME)
            .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }
}
