use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

pub use crate::token::Secret;

pub const MAX_ID_LEN: usize = 128;
pub const CONN_HANDLE_PREFIX: &str = "conn.";
const OAUTH_DIR: &str = "oauth";
const VAULT_CACERT_ENV: &str = "VAULT_CACERT";
const VAULT_TOKEN_HEADER: &str = "X-Vault-Token";
const VAULT_TIMEOUT: Duration = Duration::from_secs(5);
const LIST_CONCURRENCY: usize = 8;

#[derive(Serialize, Clone, PartialEq, Eq)]
pub struct ApiKeyRecord {
    pub header: String,
    pub value: String,
    pub host: String,
}

impl fmt::Debug for ApiKeyRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ApiKeyRecord")
            .field("header", &self.header)
            .field("value", &"<redacted>")
            .field("host", &self.host)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefreshRecord {
    pub listed_id: String,
    pub refresh_token: Secret,
    expires_at: Option<u64>,
}

impl RefreshRecord {
    #[must_use]
    pub fn new(listed_id: String, refresh_token: Secret, expires_at: Option<SystemTime>) -> Self {
        let secs = |t: SystemTime| t.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        Self {
            listed_id,
            refresh_token,
            expires_at: expires_at.map(secs),
        }
    }

    #[must_use]
    pub fn expires_at(&self) -> Option<SystemTime> {
        let secs = self.expires_at?;
        UNIX_EPOCH.checked_add(Duration::from_secs(secs))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRefresh {
    pub user_id: String,
    pub connection_id: String,
    pub record: RefreshRecord,
    pub version: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CasWrite {
    Written,
    Conflict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultError {
    InvalidId,
    Unavailable,
}

#[tonic::async_trait]
pub trait CredentialVault: Send + Sync {
    async fn put(&self, uid: &str, conn: &str, record: &ApiKeyRecord) -> Result<(), VaultError>;
    async fn delete(&self, uid: &str, conn: &str) -> Result<(), VaultError>;
}

#[tonic::async_trait]
pub trait RefreshStore: Send + Sync {
    async fn put_refresh(
        &self,
        uid: &str,
        conn: &str,
        record: &RefreshRecord,
    ) -> Result<(), VaultError>;
    async fn delete_refresh(&self, uid: &str, conn: &str) -> Result<(), VaultError>;
    async fn list_refresh(&self) -> Result<Vec<StoredRefresh>, VaultError>;
    async fn cas_put_refresh(
        &self,
        uid: &str,
        conn: &str,
        record: &RefreshRecord,
        version: u64,
    ) -> Result<CasWrite, VaultError>;
    async fn refresh_version(&self, uid: &str, conn: &str) -> Result<Option<u64>, VaultError>;
}

#[must_use]
pub fn safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_ID_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[must_use]
pub fn cred_path(uid: &str, conn: &str) -> Option<String> {
    (safe_id(uid) && safe_id(conn)).then(|| format!("users/{uid}/creds/{CONN_HANDLE_PREFIX}{conn}"))
}

#[must_use]
pub fn refresh_path(uid: &str, conn: &str) -> Option<String> {
    (safe_id(uid) && safe_id(conn))
        .then(|| format!("users/{uid}/{OAUTH_DIR}/{CONN_HANDLE_PREFIX}{conn}"))
}

#[derive(Clone)]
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

#[derive(Serialize)]
struct WriteBody<'a, T> {
    data: &'a T,
}

#[derive(Deserialize)]
struct ListBody {
    data: ListKeys,
}

#[derive(Deserialize)]
struct ListKeys {
    keys: Vec<String>,
}

#[derive(Deserialize)]
struct ReadBody<T> {
    data: ReadData<T>,
}

#[derive(Deserialize)]
struct ReadData<T> {
    data: T,
    metadata: Metadata,
}

#[derive(Deserialize)]
struct Metadata {
    version: u64,
}

fn check_status(status: StatusCode) -> Result<(), VaultError> {
    if !status.is_success() {
        tracing::warn!(status = status.as_u16(), "vault returned an error");
        return Err(VaultError::Unavailable);
    }
    Ok(())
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

    async fn response(
        &self,
        req: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, VaultError> {
        let sent = req.header(VAULT_TOKEN_HEADER, &self.token).send().await;
        sent.map_err(|e| {
            tracing::warn!(connect = e.is_connect(), "vault request failed");
            VaultError::Unavailable
        })
    }

    async fn send(&self, req: reqwest::RequestBuilder) -> Result<(), VaultError> {
        check_status(self.response(req).await?.status())
    }

    async fn fetch<T: DeserializeOwned>(&self, url: String) -> Result<Option<T>, VaultError> {
        let resp = self.response(self.client.get(url)).await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        check_status(resp.status())?;
        let body = resp.json::<T>().await.map_err(|_| {
            tracing::warn!("vault answer unreadable");
            VaultError::Unavailable
        })?;
        Ok(Some(body))
    }

    async fn list_keys(&self, path: &str) -> Result<Vec<String>, VaultError> {
        let url = format!("{}/v1/secret/metadata/{path}?list=true", self.addr);
        let body = self.fetch::<ListBody>(url).await?;
        Ok(body.map_or_default(|b| b.data.keys))
    }

    fn refresh_url(&self, uid: &str, conn: &str) -> Result<String, VaultError> {
        let path = refresh_path(uid, conn).ok_or(VaultError::InvalidId)?;
        Ok(format!("{}/v1/secret/data/{path}", self.addr))
    }

    async fn read_refresh(
        &self,
        uid: &str,
        conn: &str,
    ) -> Result<Option<StoredRefresh>, VaultError> {
        let url = self.refresh_url(uid, conn)?;
        let body = self.fetch::<ReadBody<RefreshRecord>>(url).await?;
        let (user_id, connection_id) = (uid.to_owned(), conn.to_owned());
        Ok(body.map(|b| StoredRefresh {
            user_id,
            connection_id,
            record: b.data.data,
            version: b.data.metadata.version,
        }))
    }

    async fn user_conns(self, uid: String) -> Vec<(String, String)> {
        let keys = match self.list_keys(&format!("users/{uid}/{OAUTH_DIR}/")).await {
            Ok(keys) => keys,
            Err(e) => {
                tracing::warn!(user_id = %uid, error = ?e, "refresh listing of user failed");
                return Vec::new();
            }
        };
        let conns = keys
            .iter()
            .filter_map(|k| k.strip_prefix(CONN_HANDLE_PREFIX));
        let safe = conns.filter(|c| safe_id(c));
        safe.map(|c| (uid.clone(), c.to_owned())).collect()
    }

    async fn read_entry(self, uid: String, conn: String) -> Option<StoredRefresh> {
        match self.read_refresh(&uid, &conn).await {
            Ok(stored) => stored,
            Err(e) => {
                tracing::warn!(user_id = %uid, connection_id = %conn, error = ?e, "refresh record unreadable");
                None
            }
        }
    }
}

async fn bounded_map<I, T, F, Fut>(limit: usize, items: Vec<I>, f: F) -> Vec<T>
where
    F: Fn(I) -> Fut,
    Fut: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let permits = Arc::new(Semaphore::new(limit.max(1)));
    let mut set = JoinSet::new();
    for (i, item) in items.into_iter().enumerate() {
        let Ok(permit) = permits.clone().acquire_owned().await else {
            break;
        };
        let fut = f(item);
        set.spawn(async move {
            let _permit = permit;
            (i, fut.await)
        });
    }
    let mut done = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(result) = joined {
            done.push(result);
        } else {
            tracing::warn!("refresh listing task failed");
        }
    }
    done.sort_by_key(|r| r.0);
    done.into_iter().map(|r| r.1).collect()
}

#[tonic::async_trait]
impl CredentialVault for VaultStore {
    async fn put(&self, uid: &str, conn: &str, record: &ApiKeyRecord) -> Result<(), VaultError> {
        let path = cred_path(uid, conn).ok_or(VaultError::InvalidId)?;
        let url = format!("{}/v1/secret/data/{path}", self.addr);
        let req = self.client.post(url).json(&WriteBody { data: record });
        self.send(req).await
    }

    async fn delete(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
        let path = cred_path(uid, conn).ok_or(VaultError::InvalidId)?;
        let url = format!("{}/v1/secret/metadata/{path}", self.addr);
        self.send(self.client.delete(url)).await
    }
}

#[tonic::async_trait]
impl RefreshStore for VaultStore {
    async fn put_refresh(
        &self,
        uid: &str,
        conn: &str,
        record: &RefreshRecord,
    ) -> Result<(), VaultError> {
        let url = self.refresh_url(uid, conn)?;
        let req = self.client.post(url).json(&WriteBody { data: record });
        self.send(req).await
    }

    async fn delete_refresh(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
        let path = refresh_path(uid, conn).ok_or(VaultError::InvalidId)?;
        let url = format!("{}/v1/secret/metadata/{path}", self.addr);
        self.send(self.client.delete(url)).await
    }

    async fn list_refresh(&self) -> Result<Vec<StoredRefresh>, VaultError> {
        let users = self.list_keys("users/").await?;
        let uids: Vec<String> = users
            .iter()
            .filter_map(|k| k.strip_suffix('/'))
            .filter(|uid| safe_id(uid))
            .map(str::to_owned)
            .collect();
        let lists = bounded_map(LIST_CONCURRENCY, uids, |uid| self.clone().user_conns(uid)).await;
        let entries: Vec<(String, String)> = lists.into_iter().flatten().collect();
        let read = |(uid, conn)| self.clone().read_entry(uid, conn);
        let records = bounded_map(LIST_CONCURRENCY, entries, read).await;
        Ok(records.into_iter().flatten().collect())
    }

    async fn cas_put_refresh(
        &self,
        uid: &str,
        conn: &str,
        record: &RefreshRecord,
        version: u64,
    ) -> Result<CasWrite, VaultError> {
        let url = self.refresh_url(uid, conn)?;
        let body = serde_json::json!({ "options": { "cas": version }, "data": record });
        let resp = self.response(self.client.post(url).json(&body)).await?;
        if resp.status() == StatusCode::BAD_REQUEST {
            return Ok(CasWrite::Conflict);
        }
        check_status(resp.status()).map(|()| CasWrite::Written)
    }

    async fn refresh_version(&self, uid: &str, conn: &str) -> Result<Option<u64>, VaultError> {
        let read = self.read_refresh(uid, conn).await?;
        Ok(read.map(|stored| stored.version))
    }
}

#[cfg(test)]
#[path = "vault_tests.rs"]
pub(crate) mod tests;
