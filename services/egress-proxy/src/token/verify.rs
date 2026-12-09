//! Per-request execution-token verification.

use exec_token::{body_hash, Claims, Destination, KeySet};
use http::{HeaderMap, Method, Uri};
use serde::Serialize;
use service_kit::host::normalize_host;

use super::ReplayCache;

/// Header carrying the execution token.
pub const TOKEN_HEADER: &str = "x-execution-token";
/// Largest redirect budget (`rd`) a token may carry.
pub const MAX_REDIRECTS: u8 = 3;

/// Why a request was refused; serializes to the contract code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// No token presented.
    TokenMissing,
    /// Token malformed or unverifiable.
    TokenInvalid,
    /// Token expired.
    TokenExpired,
    /// Token use count exhausted.
    TokenReplayed,
    /// Request does not match `dst`.
    DestinationMismatch,
    /// Body hash differs from `bh`.
    BodyMismatch,
    /// Credential does not belong to the token's user.
    CredentialNotOwned,
    /// The user's secret exists on this host but is not attached to the calling agent.
    #[serde(rename = "secret_not_attached_to_you")]
    CredentialNotAttached,
    /// The request path is outside the secret's path prefixes.
    #[serde(rename = "secret_prefix_mismatch")]
    CredentialPrefixMismatch,
    /// Credential is pinned to a different host than the destination.
    CredentialHostMismatch,
}

impl Reason {
    /// The contract reason code.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TokenMissing => "token_missing",
            Self::TokenInvalid => "token_invalid",
            Self::TokenExpired => "token_expired",
            Self::TokenReplayed => "token_replayed",
            Self::DestinationMismatch => "destination_mismatch",
            Self::BodyMismatch => "body_mismatch",
            Self::CredentialNotOwned => "credential_not_owned",
            Self::CredentialNotAttached => "secret_not_attached_to_you",
            Self::CredentialPrefixMismatch => "secret_prefix_mismatch",
            Self::CredentialHostMismatch => "credential_host_mismatch",
        }
    }
}

fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "http" => Some(80),
        "https" => Some(443),
        _ => None,
    }
}

fn segment_is_dot(seg: &str) -> bool {
    let s = seg.replace("%2e", ".").replace("%2E", ".");
    s == "." || s == ".."
}

fn path_has_traversal(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    path.contains('\\')
        || lower.contains("%2f")
        || lower.contains("%5c")
        || path.split('/').any(segment_is_dot)
}

fn prefix_matches(path: &str, prefix: &str) -> bool {
    if prefix.is_empty() || prefix.ends_with('/') {
        return path.starts_with(prefix);
    }
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|r| r.starts_with('/'))
}

fn destination_matches(dst: &Destination, method: &Method, uri: &Uri) -> bool {
    let Some(scheme) = uri.scheme_str() else {
        return false;
    };
    let port = uri.port_u16().or_else(|| default_port(scheme));
    scheme == dst.scheme
        && uri
            .host()
            .is_some_and(|h| normalize_host(h) == normalize_host(&dst.host))
        && port == Some(dst.port)
        && method.as_str() == dst.method
        && !path_has_traversal(uri.path())
        && prefix_matches(uri.path(), &dst.path_prefix)
}

fn body_matches(claims: &Claims, method: &Method, body: &[u8]) -> bool {
    if method == Method::GET || method == Method::HEAD {
        return true;
    }
    claims.bh.as_deref() == Some(body_hash(body).as_str())
}

/// A redirect budget is only valid within the cap and never with a credential
/// (a followed redirect must not carry injected secrets).
fn redirect_budget_valid(claims: &Claims) -> bool {
    match claims.rd {
        None | Some(0) => true,
        Some(n) => n <= MAX_REDIRECTS && claims.cred.is_empty(),
    }
}

fn check(claims: &Claims, method: &Method, uri: &Uri, body: &[u8]) -> Result<(), Reason> {
    if !redirect_budget_valid(claims) {
        return Err(Reason::TokenInvalid);
    }
    if !destination_matches(&claims.dst, method, uri) {
        return Err(Reason::DestinationMismatch);
    }
    if !body_matches(claims, method, body) {
        return Err(Reason::BodyMismatch);
    }
    Ok(())
}

/// Verifies the request's execution token and consumes one use.
///
/// The use counter is touched only after every other check passed.
pub fn verify_request(
    headers: &HeaderMap,
    method: &Method,
    uri: &Uri,
    body: &[u8],
    keys: &KeySet,
    cache: &ReplayCache,
    now: u64,
) -> Result<Claims, Reason> {
    let raw = headers.get(TOKEN_HEADER).ok_or(Reason::TokenMissing)?;
    let token = raw.to_str().map_err(|_| Reason::TokenInvalid)?;
    let claims = exec_token::verify(token, keys, now).map_err(|e| match e {
        exec_token::TokenError::Expired => Reason::TokenExpired,
        exec_token::TokenError::Invalid => Reason::TokenInvalid,
    })?;
    let result = check(&claims, method, uri, body).and_then(|()| {
        if cache.try_use(&claims.jti, claims.n, claims.exp, now) {
            Ok(())
        } else {
            Err(Reason::TokenReplayed)
        }
    });
    if let Err(reason) = result {
        let jti_hash = body_hash(claims.jti.as_bytes());
        tracing::warn!(
            reason = reason.as_str(),
            jti_hash,
            "execution token refused"
        );
    }
    result.map(|()| claims)
}
