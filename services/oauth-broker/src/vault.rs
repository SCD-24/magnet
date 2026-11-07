//! Vault KV v2 writer for connection credentials (`secret/data/users/<uid>/creds/conn.<id>`).

use std::fmt;
use std::time::Duration;

use serde::Serialize;

/// Longest accepted user or connection id.
pub const MAX_ID_LEN: usize = 128;
/// Handle prefix of connection credentials; the Egress Proxy resolves `conn.<id>`.
pub const CONN_HANDLE_PREFIX: &str = "conn.";
/// Vault auth header.
const VAULT_TOKEN_HEADER: &str = "X-Vault-Token";
/// Timeout for Vault requests.
const VAULT_TIMEOUT: Duration = Duration::from_secs(5);

/// The record stored for one connection, in the shape the Egress Proxy reads. `value` is a secret.
#[derive(Serialize, Clone, PartialEq, Eq)]
pub struct ApiKeyRecord {
    /// Header name, e.g. `Authorization`.
    pub header: String,
    /// Full header value, e.g. `Bearer ...`.
    pub value: String,
    /// The only host the credential may be sent to.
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

/// Vault write failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultError {
    /// A user or connection id cannot form a safe path; nothing was sent.
    InvalidId,
    /// Vault was unreachable or refused the request.
    Unavailable,
}

/// Writes and removes connection credentials.
#[tonic::async_trait]
pub trait CredentialVault: Send + Sync {
    /// Stores `record` for connection `conn` of user `uid`, replacing any previous one.
    async fn put(&self, uid: &str, conn: &str, record: &ApiKeyRecord) -> Result<(), VaultError>;
    /// Removes the credential of connection `conn` of user `uid`.
    async fn delete(&self, uid: &str, conn: &str) -> Result<(), VaultError>;
}

/// True for non-empty `[A-Za-z0-9_-]` strings of bounded length: no path separators or dots.
#[must_use]
pub fn safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_ID_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// KV path of a connection credential; `None` when an id is unsafe.
#[must_use]
pub fn cred_path(uid: &str, conn: &str) -> Option<String> {
    (safe_id(uid) && safe_id(conn)).then(|| format!("users/{uid}/creds/{CONN_HANDLE_PREFIX}{conn}"))
}

/// Vault KV v2 backed writer.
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
struct WriteBody<'a> {
    data: &'a ApiKeyRecord,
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

    /// Sends `req` with the Vault token; any non-2xx answer is a failure.
    async fn send(&self, req: reqwest::RequestBuilder) -> Result<(), VaultError> {
        let sent = req.header(VAULT_TOKEN_HEADER, &self.token).send().await;
        let resp = sent.map_err(|e| {
            tracing::warn!(connect = e.is_connect(), "vault request failed");
            VaultError::Unavailable
        })?;
        let status = resp.status();
        if !status.is_success() {
            tracing::warn!(status = status.as_u16(), "vault returned an error");
            return Err(VaultError::Unavailable);
        }
        Ok(())
    }
}

#[tonic::async_trait]
impl CredentialVault for VaultStore {
    async fn put(&self, uid: &str, conn: &str, record: &ApiKeyRecord) -> Result<(), VaultError> {
        let path = cred_path(uid, conn).ok_or(VaultError::InvalidId)?;
        let url = format!("{}/v1/secret/data/{path}", self.addr);
        let req = self.client.post(url).json(&WriteBody { data: record });
        self.send(req).await
    }

    /// Deletes the metadata, which removes every stored version of the key.
    async fn delete(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
        let path = cred_path(uid, conn).ok_or(VaultError::InvalidId)?;
        let url = format!("{}/v1/secret/metadata/{path}", self.addr);
        self.send(self.client.delete(url)).await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::http::{HeaderMap, Method, StatusCode, Uri};
    use axum::Router;
    use tokio::net::TcpListener;

    use super::*;

    const SECRET: &str = "sk-live-do-not-leak";

    /// One request seen by the fake Vault: method, path, token header, body.
    type Seen = Arc<Mutex<Vec<(Method, String, String, String)>>>;

    /// A local fake Vault that records every request and answers `status`.
    async fn fake_vault(status: StatusCode) -> (VaultStore, Seen) {
        let seen: Seen = Arc::default();
        let log = seen.clone();
        let app = Router::new().fallback(
            move |method: Method, uri: Uri, headers: HeaderMap, body: String| {
                let token = headers
                    .get(VAULT_TOKEN_HEADER)
                    .map(|v| v.to_str().unwrap().to_owned());
                log.lock().unwrap().push((
                    method,
                    uri.path().to_owned(),
                    token.unwrap_or_default(),
                    body,
                ));
                async move { status }
            },
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let store = VaultStore::new(&format!("http://{addr}/"), "vt-secret".into()).unwrap();
        (store, seen)
    }

    fn record() -> ApiKeyRecord {
        ApiKeyRecord {
            header: "Authorization".into(),
            value: format!("Bearer {SECRET}"),
            host: "api.example.test".into(),
        }
    }

    #[tokio::test]
    async fn put_writes_the_connection_path_and_never_the_host_index() {
        let (store, seen) = fake_vault(StatusCode::NO_CONTENT).await;
        store.put("u1", "c1", &record()).await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        let (method, path, token, body) = &seen[0];
        assert_eq!(method, Method::POST);
        assert_eq!(path, "/v1/secret/data/users/u1/creds/conn.c1");
        assert!(!path.contains("/hosts/"));
        assert_eq!(token, "vt-secret");
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        let want = serde_json::json!({"data": {
            "header": "Authorization", "value": format!("Bearer {SECRET}"), "host": "api.example.test"
        }});
        assert_eq!(body, want);
    }

    #[tokio::test]
    async fn delete_removes_every_version_of_the_connection_credential() {
        let (store, seen) = fake_vault(StatusCode::NO_CONTENT).await;
        store.delete("u1", "c1").await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, Method::DELETE);
        assert_eq!(seen[0].1, "/v1/secret/metadata/users/u1/creds/conn.c1");
    }

    #[tokio::test]
    async fn vault_errors_fail_closed() {
        let (store, _seen) = fake_vault(StatusCode::INTERNAL_SERVER_ERROR).await;
        assert_eq!(
            store.put("u1", "c1", &record()).await,
            Err(VaultError::Unavailable)
        );
        assert_eq!(store.delete("u1", "c1").await, Err(VaultError::Unavailable));
    }

    #[tokio::test]
    async fn unsafe_ids_send_nothing() {
        let (store, seen) = fake_vault(StatusCode::NO_CONTENT).await;
        for (uid, conn) in [
            ("u1", "../x"),
            ("u1/..", "c1"),
            ("", "c1"),
            ("u1", "a.b"),
            ("u1", "a\\b"),
        ] {
            assert_eq!(
                store.put(uid, conn, &record()).await,
                Err(VaultError::InvalidId)
            );
            assert_eq!(store.delete(uid, conn).await, Err(VaultError::InvalidId));
        }
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn debug_output_redacts_secrets() {
        let store = VaultStore::new("http://vault:8200", "vt-secret".into()).unwrap();
        let dbg = format!("{store:?} {:?}", record());
        assert!(!dbg.contains("vt-secret"), "{dbg}");
        assert!(!dbg.contains(SECRET), "{dbg}");
        assert!(dbg.contains("api.example.test"), "{dbg}");
    }
}
