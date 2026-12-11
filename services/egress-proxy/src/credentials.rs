//! Credential resolution: the `CredentialStore` trait and a Vault KV v2 implementation.

use std::collections::HashMap;
use std::fmt;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use service_kit::host::normalize_host;

use crate::token::TOKEN_HEADER;
use crate::vm::route_select::Route;

mod host_index;
#[cfg(test)]
pub(crate) mod host_index_tests;
mod injections;
#[cfg(test)]
mod injections_tests;

pub(crate) use host_index::HostDoc;
pub use host_index::{HostIndexCache, INDEX_CACHE_MAX, INDEX_TTL};
pub use injections::Injection;
use injections::Secret;

/// Longest accepted `uid` / credential handle.
pub const MAX_SEGMENT_LEN: usize = 128;
/// Vault auth header.
/// Environment variable naming the PEM file of the CA that signed Vault's certificate.
const VAULT_CACERT_ENV: &str = "VAULT_CACERT";
const VAULT_TOKEN_HEADER: &str = "X-Vault-Token";
/// Timeout for Vault requests.
const VAULT_TIMEOUT: Duration = Duration::from_secs(5);
/// Handle prefix of user secrets, the only credentials the host index may name.
pub(crate) const USER_HANDLE_PREFIX: &str = "user.";
/// Header names a record may never inject: they decide the destination, the body
/// framing or the connection, or belong to the proxy. `Authorization` is allowed.
const BLOCKED_HEADERS: [&str; 11] = [
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "upgrade",
    "expect",
    "cookie",
    TOKEN_HEADER,
];
/// Every header with this prefix is blocked too.
const BLOCKED_PREFIX: &str = "proxy-";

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

/// A credential with the one host its record pins it to, when it names one.
#[derive(Debug)]
pub struct CredentialRecord {
    /// The header to inject.
    pub cred: Credential,
    /// The only destination host this credential may be sent to.
    pub host: Option<String>,
    /// The other headers of a multi-header record, whose [`Self::cred`] is one
    /// of its secret ones. Empty for a single-header record.
    pub extra: Vec<Injection>,
}

impl CredentialRecord {
    /// A record that injects only `cred`.
    #[must_use]
    pub fn single(cred: Credential, host: Option<String>) -> Self {
        let extra = Vec::new();
        Self { cred, host, extra }
    }

    /// True unless the record pins another host than `host`.
    #[must_use]
    pub fn allows(&self, host: &str) -> bool {
        self.host
            .as_deref()
            .is_none_or(|pin| normalize_host(pin) == normalize_host(host))
    }
}

/// Credential lookup failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredError {
    /// The handle does not exist for this user (maps to `credential_not_owned`).
    NotOwned,
    /// The route exists but does not list the calling agent (`secret_not_attached_to_you`, the
    /// Guard's code for the same condition).
    NotAttached,
    /// The route lists the agent, but the request path is outside the secret's path prefixes
    /// (`secret_prefix_mismatch`, the Guard's code for the same condition).
    PrefixMismatch,
    /// The store failed; the proxy fails closed with 502.
    Unavailable,
    /// The credential is pinned to another host (`credential_host_mismatch`).
    HostMismatch,
    /// The Guard could not say which secret windows are open, so whether a secret may be used is
    /// unknown (`secret_window_unavailable`, 503). Never read as "no window" and never as "open".
    WindowUnavailable,
}

/// Source of credentials, keyed by the owning user and handle.
#[tonic::async_trait]
pub trait CredentialStore: Send + Sync {
    /// Resolves `handle` only if it belongs to `uid`.
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError>;

    /// [`Self::resolve`] plus the record's host pin; stores without pins have none.
    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        let cred = self.resolve(uid, handle).await?;
        Ok(CredentialRecord::single(cred, None))
    }

    /// The handle `uid` stored for `host`, `None` if there is none. Stores
    /// without a host index fail closed.
    async fn host_handle(&self, _uid: &str, _host: &str) -> Result<Option<String>, CredError> {
        Err(CredError::Unavailable)
    }

    /// The routes `uid` stored for `host`, empty if there are none. Stores
    /// that only know [`Self::host_handle`] yield one all-agents default route.
    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        let handle = self.host_handle(uid, host).await?;
        Ok(handle.map(default_route).into_iter().collect())
    }
}

/// The route a legacy `{handle}` index entry stands for: every agent, no prefixes.
fn default_route(handle: String) -> Route {
    Route {
        handle,
        prefixes: Vec::new(),
        agents: Vec::new(),
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    }
}

/// The handle of the all-agents default route, the one legacy callers can use.
fn default_handle(routes: &[Route]) -> Option<String> {
    let all_agents = |r: &&Route| r.prefixes.is_empty() && r.agents.is_empty();
    routes.iter().find(all_agents).map(|r| r.handle.clone())
}

/// Store used when Vault is not configured: every lookup fails closed.
pub struct NoCredentials;

#[tonic::async_trait]
impl CredentialStore for NoCredentials {
    async fn resolve(&self, _uid: &str, _handle: &str) -> Result<Credential, CredError> {
        Err(CredError::Unavailable)
    }
}

/// True if a credential record may not inject the header `name` (any case).
fn is_blocked_header(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with(BLOCKED_PREFIX) || BLOCKED_HEADERS.contains(&name.as_str())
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
struct Outer<T> {
    data: Inner<T>,
}

#[derive(Deserialize)]
struct Inner<T> {
    data: T,
}

/// Vault KV v2 backed store (`secret/data/users/<uid>/creds/<handle>`, host
/// index `secret/data/users/<uid>/hosts/<host>`).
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
    /// A private CA for an `https://` Vault comes from the PEM file named by `VAULT_CACERT`
    /// (Compose: the dev CA that signed Vault's certificate); the client then trusts only that
    /// file. Unset keeps the bundled public roots.
    ///
    /// # Errors
    /// Fails if `VAULT_CACERT` names an unreadable or invalid file, or the client cannot be built.
    pub fn new(
        addr: &str,
        token: String,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let client = service_kit::http_client::builder_trusting_env_ca(VAULT_CACERT_ENV)?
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

    /// Keeps this store's own Vault token alive (#819): renews it at half its lease until the
    /// returned handle is dropped. Must run inside a tokio runtime.
    #[must_use]
    pub fn spawn_renewal(&self) -> service_kit::vault_renew::TokenRenewal {
        service_kit::vault_renew::spawn(self.client.clone(), self.addr.clone(), self.token.clone())
    }

    /// Builds from `VAULT_ADDR` and `VAULT_TOKEN`; `None` if unset or unusable.
    #[must_use]
    pub fn from_env() -> Option<Self> {
        let addr = std::env::var("VAULT_ADDR").ok()?;
        let token = std::env::var("VAULT_TOKEN").ok()?;
        match Self::new(&addr, token) {
            Ok(store) => Some(store),
            Err(e) => {
                tracing::error!(error = %e, "vault client not built; Vault is unusable");
                None
            }
        }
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

    /// Reads a KV v2 document under `secret/data/`; `None` when it is missing.
    async fn read_kv<T: DeserializeOwned>(&self, path: &str) -> Result<Option<T>, CredError> {
        let url = format!("{}/v1/secret/data/{path}", self.addr);
        let resp = self.fetch(url).await?;
        let status = resp.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            tracing::warn!(status = status.as_u16(), "vault returned an error");
            return Err(CredError::Unavailable);
        }
        let body: Outer<T> = resp.json().await.map_err(|_| CredError::Unavailable)?;
        Ok(Some(body.data.data))
    }
}

#[tonic::async_trait]
impl CredentialStore for VaultStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        Ok(self.resolve_record(uid, handle).await?.cred)
    }

    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        if !safe_segment(uid) || !safe_handle(handle) {
            return Err(CredError::NotOwned);
        }
        let path = format!("users/{uid}/creds/{handle}");
        let secret: Option<Secret> = self.read_kv(&path).await?;
        secret.ok_or(CredError::NotOwned)?.into_record()
    }

    async fn host_handle(&self, uid: &str, host: &str) -> Result<Option<String>, CredError> {
        Ok(default_handle(&self.host_routes(uid, host).await?))
    }

    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        if !safe_segment(uid) || !safe_handle(host) {
            return Ok(Vec::new());
        }
        let path = format!("users/{uid}/hosts/{host}");
        let Some(doc) = self.read_kv::<HostDoc>(&path).await? else {
            return Ok(Vec::new());
        };
        let routes = doc.into_routes()?;
        let user_only = |r: &Route| r.handle.starts_with(USER_HANDLE_PREFIX);
        if routes.iter().all(user_only) {
            Ok(routes)
        } else {
            Err(CredError::Unavailable)
        }
    }
}
