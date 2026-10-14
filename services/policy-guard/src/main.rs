//! Policy Guard service stub: health endpoint plus an unimplemented `PolicyGuard` gRPC server.

use std::net::SocketAddr;

use guard_proto::guard::v1::policy_guard_server::{PolicyGuard, PolicyGuardServer};
use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, ConvertApprovalToRuleRequest, ConvertApprovalToRuleResponse,
    DecideApprovalRequest, DecideApprovalResponse,
};
use tonic::{Request, Response, Status};

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "policy-guard";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4200;
/// Default gRPC port.
const DEFAULT_GRPC_PORT: u16 = 4201;
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

/// Stub implementation answering every RPC with `Unimplemented`.
#[derive(Debug, Default)]
struct Guard;

#[tonic::async_trait]
impl PolicyGuard for Guard {
    async fn propose_action(
        &self,
        _request: Request<ActionRequest>,
    ) -> Result<Response<ActionOutcome>, Status> {
        Err(Status::unimplemented("ProposeAction"))
    }

    async fn decide_approval(
        &self,
        _request: Request<DecideApprovalRequest>,
    ) -> Result<Response<DecideApprovalResponse>, Status> {
        Err(Status::unimplemented("DecideApproval"))
    }

    async fn convert_approval_to_rule(
        &self,
        _request: Request<ConvertApprovalToRuleRequest>,
    ) -> Result<Response<ConvertApprovalToRuleResponse>, Status> {
        Err(Status::unimplemented("ConvertApprovalToRule"))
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
        .add_service(PolicyGuardServer::new(Guard))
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
    use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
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
    async fn propose_action_is_unimplemented() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(
            tonic::transport::Server::builder()
                .add_service(PolicyGuardServer::new(Guard))
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        let mut client = PolicyGuardClient::connect(format!("http://{addr}"))
            .await
            .unwrap();
        let err = client
            .propose_action(ActionRequest::default())
            .await
            .unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unimplemented);
    }
}
