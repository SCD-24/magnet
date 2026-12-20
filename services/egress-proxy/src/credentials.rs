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

pub const MAX_SEGMENT_LEN: usize = 128;
const VAULT_CACERT_ENV: &str = "VAULT_CACERT";
const VAULT_TOKEN_HEADER: &str = "X-Vault-Token";
const VAULT_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const USER_HANDLE_PREFIX: &str = "user.";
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
const BLOCKED_PREFIX: &str = "proxy-";

pub struct Credential {
    pub header: String,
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

#[derive(Debug)]
pub struct CredentialRecord {
    pub cred: Credential,
    pub host: Option<String>,
    pub extra: Vec<Injection>,
}

impl CredentialRecord {
    #[must_use]
    pub fn single(cred: Credential, host: Option<String>) -> Self {
        let extra = Vec::new();
        Self { cred, host, extra }
    }

    #[must_use]
    pub fn allows(&self, host: &str) -> bool {
        self.host
            .as_deref()
            .is_none_or(|pin| normalize_host(pin) == normalize_host(host))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredError {
    NotOwned,
    NotAttached,
    PrefixMismatch,
    Unavailable,
    HostMismatch,
    WindowUnavailable,
}

#[tonic::async_trait]
pub trait CredentialStore: Send + Sync {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError>;

    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        let cred = self.resolve(uid, handle).await?;
        Ok(CredentialRecord::single(cred, None))
    }

    async fn host_handle(&self, _uid: &str, _host: &str) -> Result<Option<String>, CredError> {
        Err(CredError::Unavailable)
    }

    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        let handle = self.host_handle(uid, host).await?;
        Ok(handle.map(default_route).into_iter().collect())
    }
}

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

pub struct NoCredentials;

#[tonic::async_trait]
impl CredentialStore for NoCredentials {
    async fn resolve(&self, _uid: &str, _handle: &str) -> Result<Credential, CredError> {
        Err(CredError::Unavailable)
    }
}

fn is_blocked_header(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with(BLOCKED_PREFIX) || BLOCKED_HEADERS.contains(&name.as_str())
}

#[must_use]
pub fn safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_SEGMENT_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn safe_handle(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= MAX_SEGMENT_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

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

    #[must_use]
    pub fn spawn_renewal(&self) -> service_kit::vault_renew::TokenRenewal {
        service_kit::vault_renew::spawn(self.client.clone(), self.addr.clone(), self.token.clone())
    }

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
