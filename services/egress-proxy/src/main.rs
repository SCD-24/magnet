//! Egress Proxy service stub: health endpoint plus an unimplemented `KeyDistribution` gRPC server.

use std::net::SocketAddr;

use guard_proto::guard::v1::key_distribution_server::{KeyDistribution, KeyDistributionServer};
use guard_proto::guard::v1::{KeySet, PublishKeysResponse};
use tonic::{Request, Response, Status};

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "egress-proxy";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4210;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4211;
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

/// Stub implementation answering every RPC with `Unimplemented`.
#[derive(Debug, Default)]
struct Keys;

#[tonic::async_trait]
impl KeyDistribution for Keys {
    async fn publish_keys(
        &self,
        _request: Request<KeySet>,
    ) -> Result<Response<PublishKeysResponse>, Status> {
        Err(Status::unimplemented("PublishKeys"))
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let grpc_port = service_kit::env_or("GRPC_PORT", DEFAULT_GRPC_PORT);

    let health_addr = SocketAddr::from(([0, 0, 0, 0], port));
    let grpc_addr = SocketAddr::from(([0, 0, 0, 0], grpc_port));

    let health = tokio::spawn(service_kit::serve(
        health_addr,
        service_kit::health_router(SERVICE_NAME),
        shutdown(),
    ));
    let grpc = tonic::transport::Server::builder()
        .add_service(KeyDistributionServer::new(Keys))
        .serve_with_shutdown(grpc_addr, shutdown());
    grpc.await?;
    health.await??;
    Ok(())
}

async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request as HttpRequest, StatusCode};
    use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
    use tokio_stream::wrappers::TcpListenerStream;
    use tower::ServiceExt;

    #[tokio::test]
    async fn healthz_ok() {
        let res = service_kit::health_router(SERVICE_NAME)
            .oneshot(HttpRequest::get("/healthz").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn publish_keys_is_unimplemented() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(
            tonic::transport::Server::builder()
                .add_service(KeyDistributionServer::new(Keys))
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        let mut client = KeyDistributionClient::connect(format!("http://{addr}"))
            .await
            .unwrap();
        let err = client.publish_keys(KeySet::default()).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unimplemented);
    }
}
