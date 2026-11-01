//! Shared helpers for Rust services: tracing, health endpoint, serving.

pub mod mtls;
#[cfg(test)]
mod mtls_tests;
pub mod pump;
#[cfg(any(test, feature = "test-certs"))]
pub mod test_certs;

use std::future::Future;
use std::net::SocketAddr;

use axum::{extract::State, routing::get, Json, Router};
use serde_json::{json, Value};
use tracing_subscriber::EnvFilter;

/// Path of the health endpoint.
pub const HEALTH_PATH: &str = "/healthz";
/// Status string reported when healthy.
pub const STATUS_OK: &str = "ok";

/// Initialises JSON tracing with the given default level (overridden by `RUST_LOG`).
pub fn init_tracing(service: &str, default_level: &str) {
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_level));
    let _ = tracing_subscriber::fmt()
        .json()
        .with_env_filter(filter)
        .try_init();
    tracing::info!(service, "tracing initialised");
}

async fn healthz(State(service): State<&'static str>) -> Json<Value> {
    Json(json!({ "status": STATUS_OK, "service": service }))
}

/// Builds a router exposing `GET /healthz` for `service`.
pub fn health_router(service: &'static str) -> Router {
    Router::new()
        .route(HEALTH_PATH, get(healthz))
        .with_state(service)
}

/// Serves `router` on `addr` until `shutdown` resolves.
pub async fn serve<F>(addr: SocketAddr, router: Router, shutdown: F) -> std::io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown)
        .await
}

/// Reads an env var and parses it, falling back to `default`.
pub fn env_or<T: std::str::FromStr>(key: &str, default: T) -> T {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn healthz_reports_ok() {
        let res = health_router("demo")
            .oneshot(Request::get(HEALTH_PATH).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = to_bytes(res.into_body(), 4096).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v, json!({"status": "ok", "service": "demo"}));
    }
}
