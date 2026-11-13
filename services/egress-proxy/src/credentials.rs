//! Credential resolution: the `CredentialStore` trait and a Vault KV v2 implementation.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use service_kit::host::normalize_host;
use tokio::time::Instant;

/// Longest accepted `uid` / credential handle.
pub const MAX_SEGMENT_LEN: usize = 128;
/// Vault auth header.
const VAULT_TOKEN_HEADER: &str = "X-Vault-Token";
/// Timeout for Vault requests.
const VAULT_TIMEOUT: Duration = Duration::from_secs(5);
/// Handle prefix of user secrets, the only credentials the host index may name.
const USER_HANDLE_PREFIX: &str = "user.";
/// How long a host index answer (present or missing) is reused.
pub const INDEX_TTL: Duration = Duration::from_secs(30);
/// Most host index answers kept in memory.
pub const INDEX_CACHE_MAX: usize = 1024;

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
}

impl CredentialRecord {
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
    /// The store failed; the proxy fails closed with 502.
    Unavailable,
    /// The credential is pinned to another host (`credential_host_mismatch`).
    HostMismatch,
}

/// Source of credentials, keyed by the owning user and handle.
#[tonic::async_trait]
pub trait CredentialStore: Send + Sync {
    /// Resolves `handle` only if it belongs to `uid`.
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError>;

    /// [`Self::resolve`] plus the record's host pin; stores without pins have none.
    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        let cred = self.resolve(uid, handle).await?;
        Ok(CredentialRecord { cred, host: None })
    }

    /// The handle `uid` stored for `host`, `None` if there is none. Stores
    /// without a host index fail closed.
    async fn host_handle(&self, _uid: &str, _host: &str) -> Result<Option<String>, CredError> {
        Err(CredError::Unavailable)
    }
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
struct Outer<T> {
    data: Inner<T>,
}

#[derive(Deserialize)]
struct Inner<T> {
    data: T,
}

#[derive(Deserialize)]
struct Secret {
    header: String,
    value: String,
    host: Option<String>,
}

#[derive(Deserialize)]
struct HostEntry {
    handle: String,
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
    /// # Errors
    /// Fails if the HTTP client cannot be built.
    pub fn new(addr: &str, token: String) -> Result<Self, reqwest::Error> {
        let client = service_kit::http_client::builder()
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
        let Secret {
            header,
            value,
            host,
        } = secret.ok_or(CredError::NotOwned)?;
        if header.is_empty() || value.is_empty() || host.as_deref() == Some("") {
            return Err(CredError::Unavailable);
        }
        let cred = Credential { header, value };
        Ok(CredentialRecord { cred, host })
    }

    async fn host_handle(&self, uid: &str, host: &str) -> Result<Option<String>, CredError> {
        if !safe_segment(uid) || !safe_handle(host) {
            return Ok(None);
        }
        let path = format!("users/{uid}/hosts/{host}");
        let Some(HostEntry { handle }) = self.read_kv(&path).await? else {
            return Ok(None);
        };
        if !handle.starts_with(USER_HANDLE_PREFIX) || !safe_handle(&handle) {
            return Err(CredError::Unavailable);
        }
        Ok(Some(handle))
    }
}

#[derive(Clone)]
struct IndexAnswer {
    handle: Option<String>,
    read_at: Instant,
}

impl IndexAnswer {
    fn is_fresh(&self) -> bool {
        self.read_at.elapsed() < INDEX_TTL
    }
}

/// Host index answers per `(uid, host)`, for [`INDEX_TTL`]. Errors are never
/// cached: the next caller asks the store again.
#[derive(Default)]
pub struct HostIndexCache {
    entries: Mutex<HashMap<(String, String), IndexAnswer>>,
}

impl HostIndexCache {
    fn lock(&self) -> MutexGuard<'_, HashMap<(String, String), IndexAnswer>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn store(&self, key: (String, String), handle: Option<String>) {
        let mut entries = self.lock();
        if entries.len() >= INDEX_CACHE_MAX {
            entries.retain(|_, answer| answer.is_fresh());
        }
        if entries.len() >= INDEX_CACHE_MAX {
            entries.clear();
        }
        let read_at = Instant::now();
        entries.insert(key, IndexAnswer { handle, read_at });
    }

    /// Answers currently held.
    #[must_use]
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    /// True when no answer is held.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The handle `uid` stored for `host`, from the cache or `creds`.
    ///
    /// # Errors
    /// The store failed.
    pub async fn lookup(
        &self,
        creds: &dyn CredentialStore,
        uid: &str,
        host: &str,
    ) -> Result<Option<String>, CredError> {
        let key = (uid.to_owned(), host.to_owned());
        let cached = self.lock().get(&key).cloned();
        if let Some(answer) = cached.filter(IndexAnswer::is_fresh) {
            return Ok(answer.handle);
        }
        let handle = creds.host_handle(uid, host).await?;
        self.store(key, handle.clone());
        Ok(handle)
    }
}
