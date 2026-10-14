//! In-VM daemon stub for Agent VMs: health endpoint only.

use std::net::SocketAddr;

/// Service name reported by the health endpoint.
const SERVICE_NAME: &str = "vm-daemon";
/// Default health HTTP port.
const DEFAULT_PORT: u16 = 4230;
/// Default log level.
const DEFAULT_LOG_LEVEL: &str = "info";

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    service_kit::init_tracing(SERVICE_NAME, &log_level);
    let port = service_kit::env_or("PORT", DEFAULT_PORT);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    service_kit::serve(addr, service_kit::health_router(SERVICE_NAME), async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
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
