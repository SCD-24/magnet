//! Absolute-form HTTP forward proxy enforcing execution tokens.
//!
//! Failure statuses: policy refusals are 403 `{"reason": ...}`; a credential
//! store failure is 502 `credential_unavailable` (fail closed); `CONNECT` is
//! 405; relative request targets are 400.

use std::collections::HashSet;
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

use crate::credentials::{CredError, Credential, CredentialStore};
use crate::forward::{forward, json_reason, ProxyBody};
use crate::keys::KeyState;
use crate::token::{verify_request, Reason, ReplayCache, TOKEN_HEADER};

/// Default proxy listen port (`PORT_PROXY`).
pub const DEFAULT_PROXY_PORT: u16 = 4212;
/// Env var with the comma-separated read-only host allowlist.
pub const ALLOWLIST_ENV: &str = "EGRESS_READONLY_ALLOWLIST";
/// Largest request body accepted (it is buffered to check `bh`).
const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
/// Pause after an `accept` error.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// Shared proxy state.
pub struct ProxyState {
    keys: Arc<KeyState>,
    replay: ReplayCache,
    creds: Arc<dyn CredentialStore>,
    allowlist: HashSet<String>,
    client: reqwest::Client,
}

impl ProxyState {
    /// Creates state sharing `keys` with the gRPC publisher.
    ///
    /// # Panics
    /// Panics if the HTTP client cannot be built.
    #[must_use]
    pub fn new(
        keys: Arc<KeyState>,
        creds: Arc<dyn CredentialStore>,
        allowlist: HashSet<String>,
    ) -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .expect("http client");
        Self {
            keys,
            replay: ReplayCache::default(),
            creds,
            allowlist,
            client,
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
        forward(&state.client, parts, body, None, true).await
    } else {
        forbidden(Reason::TokenMissing)
    }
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
    match resolve_cred(state, &claims).await {
        Ok(cred) => forward(&state.client, parts, body, cred.as_ref(), false).await,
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
