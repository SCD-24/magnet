//! Shared helpers for Rust services: tracing, health endpoint, serving.

pub mod ca_cert;
#[cfg(test)]
mod ca_cert_tests;
pub mod host;
pub mod http_client;
pub mod mtls;
pub mod mtls_stream;
#[cfg(test)]
mod mtls_stream_tests;
#[cfg(test)]
mod mtls_tests;
pub mod pump;
#[cfg(any(test, feature = "test-certs"))]
pub mod test_certs;
pub mod tls_provider;
#[cfg(test)]
mod tls_provider_tests;
pub mod vault_renew;

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use serde_json::{json, Value};
use tracing_subscriber::EnvFilter;

/// Path of the health endpoint.
pub const HEALTH_PATH: &str = "/healthz";
/// Status string reported when healthy.
pub const STATUS_OK: &str = "ok";
/// Status string reported by [`health_router_checked`] while its check names a problem.
pub const STATUS_DEGRADED: &str = "degraded";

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

/// Log level used when `LOG_LEVEL` is unset.
pub const DEFAULT_LOG_LEVEL: &str = "info";

/// [`init_tracing`] with the default level read from `LOG_LEVEL` (default [`DEFAULT_LOG_LEVEL`]).
pub fn init_tracing_from_env(service: &str) {
    let log_level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| DEFAULT_LOG_LEVEL.to_string());
    init_tracing(service, &log_level);
}

/// Resolves on Ctrl-C (SIGINT); a failure to install the handler resolves it at once.
pub async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

/// Current unix time in seconds; 0 when the clock is before the epoch.
#[must_use]
pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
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

/// What [`health_router_checked`] asks on every request.
struct Checked<F> {
    service: &'static str,
    check: F,
}

async fn healthz_checked<F>(State(state): State<Arc<Checked<F>>>) -> (StatusCode, Json<Value>)
where
    F: Fn() -> Option<String> + Send + Sync + 'static,
{
    let service = state.service;
    match (state.check)() {
        None => (
            StatusCode::OK,
            Json(json!({ "status": STATUS_OK, "service": service })),
        ),
        Some(reason) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": STATUS_DEGRADED, "service": service, "reason": reason })),
        ),
    }
}

/// Like [`health_router`], but `GET /healthz` first asks `check`: `None` answers as
/// [`health_router`] does, `Some(reason)` answers 503 with status [`STATUS_DEGRADED`] and the
/// reason, so a part of the service that stopped working is not reported healthy.
pub fn health_router_checked<F>(service: &'static str, check: F) -> Router
where
    F: Fn() -> Option<String> + Send + Sync + 'static,
{
    Router::new()
        .route(HEALTH_PATH, get(healthz_checked::<F>))
        .with_state(Arc::new(Checked { service, check }))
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

/// Guard that keeps Rust integration tests off any database that is not a dedicated test one.
pub mod test_db {
    /// Required suffix of the database name a test may run against.
    pub const TEST_SUFFIX: &str = "_test";

    /// Query parameter that overrides the path's database name (sqlx-postgres behaviour).
    const DBNAME_PARAM: &str = "dbname";

    /// URL prefixes a test database URL must start with.
    const SCHEME_PREFIXES: [&str; 2] = ["postgres://", "postgresql://"];

    /// Splits `url` into its path and query, dropping scheme and authority (userinfo, host).
    /// `None` when `url` does not start with a `SCHEME_PREFIXES` entry.
    fn path_and_query(url: &str) -> Option<(&str, &str)> {
        let rest = SCHEME_PREFIXES
            .iter()
            .find_map(|prefix| url.strip_prefix(prefix))?;
        let tail = rest.find(['/', '?']).map_or("", |i| &rest[i..]);
        Some(tail.split_once('?').unwrap_or((tail, "")))
    }

    /// Whether `b` may appear in a database name: ASCII letter, digit or underscore.
    fn is_name_byte(b: u8) -> bool {
        b.is_ascii_alphanumeric() || b == b'_'
    }

    /// Whether `url` has a byte outside printable ASCII (0x21..=0x7E). The url crate strips
    /// `\t`, `\n` and `\r` before parsing, so such bytes could hide the real name from this check.
    fn has_unprintable(url: &str) -> bool {
        url.bytes().any(|b| !(0x21..=0x7E).contains(&b))
    }

    /// The last `dbname` query value; a pair without `=` is `(key, "")`, as in sqlx.
    fn dbname_param(query: &str) -> Option<&str> {
        query
            .split('&')
            .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
            .filter(|(key, _)| *key == DBNAME_PARAM)
            .map(|(_, value)| value)
            .next_back()
    }

    /// The database name a client would connect to: the last `dbname` query parameter if any,
    /// else the path without its leading `/`. Allowlist: only printable ASCII URLs whose name is
    /// `[A-Za-z0-9_]+` pass. Errors are static text and never echo the URL.
    fn effective_name(url: &str) -> Result<&str, &'static str> {
        if has_unprintable(url) {
            return Err("the URL has whitespace, control or non-ASCII characters");
        }
        if url.contains('#') {
            return Err("the URL has a `#` fragment");
        }
        let (path, query) =
            path_and_query(url).ok_or("the URL does not start with a supported database scheme")?;
        if path.contains('%') || query.contains('%') {
            return Err("the URL path or query contains a `%` escape");
        }
        let name =
            dbname_param(query).unwrap_or_else(|| path.strip_prefix('/').unwrap_or_default());
        if name.is_empty() {
            return Err("the URL names no database");
        }
        if !name.bytes().all(is_name_byte) {
            return Err("the database name has characters outside `[A-Za-z0-9_]`");
        }
        Ok(name)
    }

    /// How to point the tests at a safe database.
    fn hint() -> String {
        format!("Run `pnpm test:integration`, or point DATABASE_URL at a `{TEST_SUFFIX}` database.")
    }

    /// Returns the database name `url` appears to connect to (see `effective_name`), or a static
    /// error message that never contains any part of the URL, including the parsed name. The
    /// parse is a pre-check only; `assert_test_database` asks the server.
    pub fn check(url: &str) -> Result<String, String> {
        let why = match effective_name(url) {
            Ok(name) if name.ends_with(TEST_SUFFIX) => return Ok(name.to_owned()),
            Ok(_) => format!("the database name must end in `{TEST_SUFFIX}`"),
            Err(why) => format!("{why}, so the database name cannot be verified"),
        };
        Err(format!("refusing to run tests: {why}. {}", hint()))
    }

    /// Reads `DATABASE_URL` for a test. `None` when unset; panics when the URL's database name
    /// does not end in `_test`, so a test can never touch a live database.
    ///
    /// # Panics
    /// When `DATABASE_URL` names a database whose name does not end in `_test`.
    #[must_use]
    pub fn database_url() -> Option<String> {
        let url = std::env::var("DATABASE_URL").ok()?;
        if let Err(msg) = check(&url) {
            panic!("{msg}");
        }
        Some(url)
    }

    /// Asserts that `actual`, the database name the server reports (`SELECT current_database()`
    /// on the live pool), ends in `_test`. Call it right after connecting, before any other query.
    ///
    /// # Panics
    /// When `actual` does not end in `_test`; the message names `actual` (server-reported, not
    /// a secret).
    pub fn assert_test_database(actual: &str) {
        assert!(
            actual.ends_with(TEST_SUFFIX),
            "refusing to run tests: the server reports database `{actual}`, whose name must end \
             in `{TEST_SUFFIX}`. {}",
            hint()
        );
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn rejects_live_database() {
            let err = check("postgres://u:pw@localhost:5432/magnet").unwrap_err();
            assert!(err.contains("must end in `_test`"), "{err}");
            assert!(err.contains("pnpm test:integration"), "{err}");
        }

        #[test]
        #[should_panic(expected = "must end in `_test`")]
        fn server_reported_live_database_panics() {
            assert_test_database("magnet");
        }

        #[test]
        fn server_reported_test_database_passes() {
            assert_test_database("magnet_test");
        }

        #[test]
        fn accepts_test_names_in_all_url_shapes() {
            let cases = [
                ("postgres://u:pw@h/x_test", "x_test"),
                ("postgres://u:pw@h/db_test?sslmode=disable", "db_test"),
                ("postgres:///x_test?host=/run/postgresql", "x_test"),
                ("postgresql://u:pw@h:5432/x_test", "x_test"),
                ("postgres://u:pw@h/magnet?dbname=x_test", "x_test"),
            ];
            for (url, name) in cases {
                assert_eq!(check(url), Ok(name.to_owned()), "{url}");
            }
        }

        #[test]
        fn rejects_unverifiable_urls_without_leaking_credentials() {
            let cases = [
                "postgres://u:s3cret@h/x_test?dbname=magnet",
                "postgres://u:s3cret@h/magnet#_test",
                "postgres://u:s3cret@h/x_test#frag",
                "postgres://u:s3cret@localhost",
                "postgres://u:s3cret@h?dbname=magnet_test&dbname=magnet",
                "postgres://u:s3cret@h/",
                "postgres://u:s3cret@h/?host=/x_test",
                "postgres://u:s3cret@h/magnet?x=/db_test",
                "postgres://u:s3cret@h/magnet%5Ftest",
                "postgres://u:s3cret@h/x_test?db%6Eame=magnet",
                "u:s3cret@h/x_test",
                "postgres://u:s3/cret@db.prod/magnet",
                "postgres://magnet:s3cret@dbhost/magnet_test?dbname",
                "postgres://u:s3cret@dbhost/x_test?db\tname=magnet",
                "postgres://u:s3cret@dbhost/x_test?dbname=x_test&dbna\nme=magnet",
                "postgres://u:s3cret@dbhost/x_test?dbname=magnet\r",
                "postgres://u:s3cret@dbhost/x_test?a=b c",
                "postgres://u:s3cret@dbhost/x_test?dbname=ma\u{e9}net",
                "postgres://u:s3cret@dbhost/my-db_test",
                "postgres://u:s3cret@dbhost/my.db_test",
                "postgres://u:s3cret@dbhost/x_test?dbname=a.b_test",
                "postgres:/magnet?x=://h/x_test",
                "postgres://u:p/Secret9?r@h/magnet",
            ];
            let forbidden = [
                "s3", "cret", "Secret9", "magnet", "@", "postgres", "h/", "dbhost", "db.prod",
            ];
            for url in cases {
                let err = check(url).expect_err(url);
                for needle in forbidden {
                    assert!(!err.contains(needle), "{url}: {needle} in {err}");
                }
            }
        }
    }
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

    async fn health_of(check: impl Fn() -> Option<String> + Send + Sync + 'static) -> (u16, Value) {
        let res = health_router_checked("demo", check)
            .oneshot(Request::get(HEALTH_PATH).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status().as_u16();
        let body = to_bytes(res.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    #[tokio::test]
    async fn a_checked_health_reports_ok_while_the_check_finds_nothing() {
        let (status, v) = health_of(|| None).await;
        assert_eq!(status, 200);
        assert_eq!(v, json!({"status": "ok", "service": "demo"}));
    }

    #[tokio::test]
    async fn a_checked_health_reports_the_problem_the_check_names() {
        let (status, v) = health_of(|| Some("sync stopped".into())).await;
        assert_eq!(status, 503);
        assert_eq!(
            v,
            json!({"status": "degraded", "service": "demo", "reason": "sync stopped"})
        );
    }
}
