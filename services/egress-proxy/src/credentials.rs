//! Credential resolution: the `CredentialStore` trait and a Vault KV v2 implementation.

use std::collections::HashMap;
use std::fmt;
use std::time::Duration;

use serde::Deserialize;

/// Longest accepted `uid` / credential handle.
pub const MAX_SEGMENT_LEN: usize = 128;
/// Vault auth header.
const VAULT_TOKEN_HEADER: &str = "X-Vault-Token";
/// Timeout for Vault requests.
const VAULT_TIMEOUT: Duration = Duration::from_secs(5);

/// A header to inject into the outbound request. The value is a secret.
pub struct Credential {
    /// Header name, e.g. `Authorization`.
    pub header: String,
    /// Header value, e.g. `Bearer ...`.
    pub value: String,
}

impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credential")
            .field("header", &self.header)
            .field("value", &"<redacted>")
            .finish()
    }
}

/// Credential lookup failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredError {
    /// The handle does not exist for this user (maps to `credential_not_owned`).
    NotOwned,
    /// The store failed; the proxy fails closed with 502.
    Unavailable,
}

/// Source of credentials, keyed by the owning user and handle.
#[tonic::async_trait]
pub trait CredentialStore: Send + Sync {
    /// Resolves `handle` only if it belongs to `uid`.
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError>;
}

/// Store used when Vault is not configured: every lookup fails closed.
pub struct NoCredentials;

#[tonic::async_trait]
impl CredentialStore for NoCredentials {
    async fn resolve(&self, _uid: &str, _handle: &str) -> Result<Credential, CredError> {
        Err(CredError::Unavailable)
    }
}

/// True for non-empty `[A-Za-z0-9_-]` strings of bounded length.
#[must_use]
pub fn safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_SEGMENT_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// True for credential handles: `[A-Za-z0-9._-]`, bounded, not empty/`.`/`..`.
fn safe_handle(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= MAX_SEGMENT_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Parses `handle=host` pins (comma-separated). Hosts are lower-cased.
///
/// # Errors
/// Fails on an entry that is not `handle=host`, an unsafe handle, an empty or
/// whitespace-containing host, or a handle pinned to two different hosts.
pub fn parse_cred_pins(raw: &str) -> Result<HashMap<String, String>, String> {
    let mut pins = HashMap::new();
    for entry in raw.split(',').map(str::trim).filter(|e| !e.is_empty()) {
        let Some((handle, host)) = entry.split_once('=') else {
            return Err("entry is not handle=host".to_string());
        };
        let (handle, host) = (handle.trim(), host.trim().to_ascii_lowercase());
        let host_ok = !host.is_empty() && !host.contains(|c: char| c.is_whitespace() || c == '=');
        if !safe_handle(handle) || !host_ok {
            return Err("entry is not a valid handle=host".to_string());
        }
        if pins
            .insert(handle.to_string(), host.clone())
            .is_some_and(|old| old != host)
        {
            return Err("handle pinned to more than one host".to_string());
        }
    }
    Ok(pins)
}

#[derive(Deserialize)]
struct Outer {
    data: Inner,
}

#[derive(Deserialize)]
struct Inner {
    data: Secret,
}

#[derive(Deserialize)]
struct Secret {
    header: String,
    value: String,
}

/// Vault KV v2 backed store (`secret/data/users/<uid>/creds/<handle>`).
pub struct VaultStore {
    client: reqwest::Client,
    addr: String,
    token: String,
}

impl fmt::Debug for VaultStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultStore")
            .field("addr", &self.addr)
            .field("token", &"<redacted>")
            .finish_non_exhaustive()
    }
}

impl VaultStore {
    /// Creates a store talking to `addr` (e.g. `https://vault:8200`) with `token`.
    ///
    /// # Errors
    /// Fails if the HTTP client cannot be built.
    pub fn new(addr: &str, token: String) -> Result<Self, reqwest::Error> {
        let client = reqwest::Client::builder()
            .timeout(VAULT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let addr = addr.trim_end_matches('/').to_string();
        Ok(Self {
            client,
            addr,
            token,
        })
    }

    /// Builds from `VAULT_ADDR` and `VAULT_TOKEN`; `None` if unset or unusable.
    #[must_use]
    pub fn from_env() -> Option<Self> {
        let addr = std::env::var("VAULT_ADDR").ok()?;
        let token = std::env::var("VAULT_TOKEN").ok()?;
        Self::new(&addr, token).ok()
    }

    async fn fetch(&self, url: String) -> Result<reqwest::Response, CredError> {
        let sent = self
            .client
            .get(url)
            .header(VAULT_TOKEN_HEADER, &self.token)
            .send()
            .await;
        sent.map_err(|e| {
            tracing::warn!(connect = e.is_connect(), "vault request failed");
            CredError::Unavailable
        })
    }
}

#[tonic::async_trait]
impl CredentialStore for VaultStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        if !safe_segment(uid) || !safe_handle(handle) {
            return Err(CredError::NotOwned);
        }
        let path = format!("/v1/secret/data/users/{uid}/creds/{handle}");
        let resp = self.fetch(format!("{}{path}", self.addr)).await?;
        let status = resp.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Err(CredError::NotOwned);
        }
        if !status.is_success() {
            tracing::warn!(status = status.as_u16(), "vault returned an error");
            return Err(CredError::Unavailable);
        }
        let body: Outer = resp.json().await.map_err(|_| CredError::Unavailable)?;
        let Secret { header, value } = body.data.data;
        if header.is_empty() || value.is_empty() {
            return Err(CredError::Unavailable);
        }
        Ok(Credential { header, value })
    }
}
