//! Absolute-form HTTP forward proxy enforcing execution tokens.
//!
//! Failure statuses: policy refusals are 403 `{"reason": ...}` (including
//! `destination_private` and `credential_host_mismatch`); a credential store
//! failure is 502 `credential_unavailable` (fail closed); an upstream timeout
//! is 504 `upstream_timeout`; an oversized upstream response is 502
//! `response_too_large`; `CONNECT` is 405; relative request targets are 400.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use exec_token::Claims;
use http::request::Parts;
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::{TcpListener, TcpStream};

use crate::addr::{
    parse_private_allowlist, HostLookup, OpenResolver, PublicResolver, SystemLookup,
};
use crate::credentials::{parse_cred_pins, CredError, Credential, CredentialStore};
use crate::forward::{forward, json_reason, Egress, ProxyBody};
use crate::token::{verify_request, Reason, ReplayCache, TOKEN_HEADER};
use token_verify::keys::KeyState;

/// Default proxy listen port (`PORT_PROXY`).
pub const DEFAULT_PROXY_PORT: u16 = 4212;
/// Env var with the comma-separated read-only host allowlist.
pub const ALLOWLIST_ENV: &str = "EGRESS_READONLY_ALLOWLIST";
/// Env var with the comma-separated `host:port` private destination allowlist.
pub const PRIVATE_ALLOWLIST_ENV: &str = "EGRESS_PRIVATE_HOST_ALLOWLIST";
/// Env var with the connect timeout in milliseconds.
pub const CONNECT_TIMEOUT_ENV: &str = "EGRESS_CONNECT_TIMEOUT_MS";
/// Env var with the total upstream budget in milliseconds (all redirect hops
/// and the relayed body together, not per hop). Callers must keep their own
/// deadline strictly above this (connector-runner reads the same env name and
/// uses it + 2 s) so the proxy answers first with its own reason.
pub const UPSTREAM_TIMEOUT_ENV: &str = "EGRESS_UPSTREAM_TIMEOUT_MS";
/// Env var with the maximum relayed response size in bytes.
pub const MAX_RESPONSE_ENV: &str = "EGRESS_MAX_RESPONSE_BYTES";
/// Env var with `handle=host` credential host pins.
pub const CRED_PINS_ENV: &str = "EGRESS_CRED_HOST_PINS";
/// Default connect timeout.
const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;
/// Default total upstream budget. Callers' deadlines must stay strictly above
/// it (connector-runner's `web_fetch` uses it + 2 s).
const DEFAULT_UPSTREAM_TIMEOUT_MS: u64 = 20_000;
/// Default response size cap (5 MiB).
const DEFAULT_MAX_RESPONSE_BYTES: u64 = 5 * 1024 * 1024;
/// Largest request body accepted (it is buffered to check `bh`).
const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
/// Pause after an `accept` error.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// Egress hardening settings.
#[derive(Clone)]
pub struct ProxyConfig {
    /// Connect timeout.
    pub connect_timeout: Duration,
    /// Total budget for one proxied request: all followed redirect hops and
    /// relaying the body share this single deadline. Callers must keep their
    /// own deadline strictly above it (connector-runner uses it + 2 s margin).
    pub upstream_timeout: Duration,
    /// Largest response body relayed.
    pub max_response_bytes: u64,
    /// Exact `host:port` entries allowed to be private.
    pub private_allowlist: HashSet<String>,
    /// Credential handle → the only host it may be sent to (lower-case).
    pub cred_pins: HashMap<String, String>,
    /// Name lookup (injectable; tests never use real DNS).
    pub lookup: Arc<dyn HostLookup>,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
            upstream_timeout: Duration::from_millis(DEFAULT_UPSTREAM_TIMEOUT_MS),
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            private_allowlist: HashSet::new(),
            cred_pins: HashMap::new(),
            lookup: Arc::new(SystemLookup),
        }
    }
}

fn positive(get: &dyn Fn(&str) -> Option<String>, key: &str, default: u64) -> Result<u64, String> {
    match get(key) {
        None => Ok(default),
        Some(raw) => match raw.trim().parse::<u64>() {
            Ok(v) if v > 0 => Ok(v),
            _ => Err(format!("{key} must be a positive integer")),
        },
    }
}

impl ProxyConfig {
    /// Reads the configuration from the process environment.
    ///
    /// # Errors
    /// Fails on a malformed value (the service must not start).
    pub fn from_env() -> Result<Self, String> {
        Self::from_vars(&|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get`.
    ///
    /// # Errors
    /// Fails on a malformed value.
    pub fn from_vars(get: &dyn Fn(&str) -> Option<String>) -> Result<Self, String> {
        let connect = positive(get, CONNECT_TIMEOUT_ENV, DEFAULT_CONNECT_TIMEOUT_MS)?;
        let upstream = positive(get, UPSTREAM_TIMEOUT_ENV, DEFAULT_UPSTREAM_TIMEOUT_MS)?;
        let max = positive(get, MAX_RESPONSE_ENV, DEFAULT_MAX_RESPONSE_BYTES)?;
        let private = get(PRIVATE_ALLOWLIST_ENV).unwrap_or_default();
        let pins = get(CRED_PINS_ENV).unwrap_or_default();
        Ok(Self {
            connect_timeout: Duration::from_millis(connect),
            upstream_timeout: Duration::from_millis(upstream),
            max_response_bytes: max,
            private_allowlist: parse_private_allowlist(&private)
                .map_err(|e| format!("{PRIVATE_ALLOWLIST_ENV}: {e}"))?,
            cred_pins: parse_cred_pins(&pins).map_err(|e| format!("{CRED_PINS_ENV}: {e}"))?,
            lookup: Arc::new(SystemLookup),
        })
    }

    fn client(&self, public: bool) -> Result<reqwest::Client, reqwest::Error> {
        let builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(self.connect_timeout);
        if public {
            let resolver = PublicResolver::new(self.lookup.clone());
            builder.dns_resolver(Arc::new(resolver)).build()
        } else {
            let resolver = OpenResolver::new(self.lookup.clone());
            builder.dns_resolver(Arc::new(resolver)).build()
        }
    }
}

/// Shared proxy state.
pub struct ProxyState {
    keys: Arc<KeyState>,
    replay: ReplayCache,
    creds: Arc<dyn CredentialStore>,
    allowlist: HashSet<String>,
    egress: Egress,
    cred_pins: HashMap<String, String>,
}

impl ProxyState {
    /// Creates state sharing `keys` with the gRPC publisher, with default
    /// limits and no private destinations.
    ///
    /// # Panics
    /// Panics if the HTTP client cannot be built.
    #[must_use]
    pub fn new(
        keys: Arc<KeyState>,
        creds: Arc<dyn CredentialStore>,
        allowlist: HashSet<String>,
    ) -> Self {
        Self::with_config(keys, creds, allowlist, ProxyConfig::default())
    }

    /// Creates state with explicit hardening settings.
    ///
    /// # Panics
    /// Panics if the HTTP client cannot be built.
    #[must_use]
    pub fn with_config(
        keys: Arc<KeyState>,
        creds: Arc<dyn CredentialStore>,
        allowlist: HashSet<String>,
        config: ProxyConfig,
    ) -> Self {
        let egress = Egress {
            public: config.client(true).expect("http client"),
            private: config.client(false).expect("http client"),
            private_allowlist: config.private_allowlist.clone(),
            max_response_bytes: config.max_response_bytes,
            total_timeout: config.upstream_timeout,
        };
        Self {
            keys,
            replay: ReplayCache::default(),
            creds,
            allowlist,
            egress,
            cred_pins: config.cred_pins,
        }
    }

    /// Parses a comma-separated host list (exact, case-insensitive match).
    #[must_use]
    pub fn parse_allowlist(raw: &str) -> HashSet<String> {
        raw.split(',')
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .collect()
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn forbidden(reason: Reason) -> Response<ProxyBody> {
    json_reason(StatusCode::FORBIDDEN, reason.as_str())
}

async fn tokenless(state: &ProxyState, parts: Parts, body: Bytes) -> Response<ProxyBody> {
    let read_only = parts.method == Method::GET || parts.method == Method::HEAD;
    let listed = parts
        .uri
        .host()
        .is_some_and(|h| state.allowlist.contains(&h.to_ascii_lowercase()));
    if read_only && listed {
        forward(&state.egress, parts, body, None, true, 0).await
    } else {
        forbidden(Reason::TokenMissing)
    }
}

/// True if the credential handle is pinned to a different host than the
/// token's destination (checked before any credential store access).
fn pin_mismatch(state: &ProxyState, claims: &Claims) -> bool {
    state
        .cred_pins
        .get(&claims.cred)
        .is_some_and(|pin| !pin.eq_ignore_ascii_case(&claims.dst.host))
}

async fn resolve_cred(
    state: &ProxyState,
    claims: &Claims,
) -> Result<Option<Credential>, CredError> {
    if claims.cred.is_empty() {
        return Ok(None);
    }
    let cred = state.creds.resolve(&claims.uid, &claims.cred).await?;
    Ok(Some(cred))
}

fn cred_failure(err: CredError) -> Response<ProxyBody> {
    match err {
        CredError::NotOwned => forbidden(Reason::CredentialNotOwned),
        CredError::Unavailable => json_reason(StatusCode::BAD_GATEWAY, "credential_unavailable"),
    }
}

async fn dispatch(state: &ProxyState, parts: Parts, body: Bytes) -> Response<ProxyBody> {
    if !parts.headers.contains_key(TOKEN_HEADER) {
        return tokenless(state, parts, body).await;
    }
    let keys = state.keys.snapshot();
    let verified = verify_request(
        &parts.headers,
        &parts.method,
        &parts.uri,
        &body,
        &keys,
        &state.replay,
        unix_now(),
    );
    let claims = match verified {
        Ok(c) => c,
        Err(reason) => return forbidden(reason),
    };
    if pin_mismatch(state, &claims) {
        return forbidden(Reason::CredentialHostMismatch);
    }
    match resolve_cred(state, &claims).await {
        Ok(cred) => {
            let rd = claims.rd.unwrap_or(0);
            forward(&state.egress, parts, body, cred.as_ref(), false, rd).await
        }
        Err(e) => cred_failure(e),
    }
}

/// Handles one proxied request.
pub async fn handle(state: Arc<ProxyState>, req: Request<Incoming>) -> Response<ProxyBody> {
    if req.method() == Method::CONNECT {
        return json_reason(StatusCode::METHOD_NOT_ALLOWED, "connect_not_supported");
    }
    if req.uri().scheme().is_none() || req.uri().authority().is_none() {
        return json_reason(StatusCode::BAD_REQUEST, "absolute_uri_required");
    }
    let (parts, body) = req.into_parts();
    match Limited::new(body, MAX_BODY_BYTES).collect().await {
        Ok(all) => dispatch(&state, parts, all.to_bytes()).await,
        Err(_) => json_reason(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large"),
    }
}

async fn serve_conn(state: Arc<ProxyState>, stream: TcpStream) {
    let svc = service_fn(move |req| {
        let state = state.clone();
        async move { Ok::<_, Infallible>(handle(state, req).await) }
    });
    let conn = http1::Builder::new().serve_connection(TokioIo::new(stream), svc);
    if let Err(e) = conn.await {
        tracing::debug!(error = %e, "proxy connection ended with error");
    }
}

/// Accepts connections on `listener` forever.
pub async fn serve(listener: TcpListener, state: Arc<ProxyState>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                tokio::spawn(serve_conn(state.clone(), stream));
            }
            Err(e) => {
                tracing::warn!(error = %e, "proxy accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
            }
        }
    }
}
