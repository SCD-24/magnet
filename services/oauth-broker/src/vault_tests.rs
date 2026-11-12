use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::Router;
use tokio::net::TcpListener;

use super::*;

const SECRET: &str = "sk-live-do-not-leak";
const REFRESH: &str = "refresh-token-do-not-leak";

/// One call seen by [`FakeRefreshStore`].
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RefreshCall {
    Put(String, String, RefreshRecord),
    Delete(String, String),
}

/// Records every write; lists `stored`; never wins a check-and-set (see [`MemVault`]).
#[derive(Default)]
pub(crate) struct FakeRefreshStore {
    pub(crate) calls: Mutex<Vec<RefreshCall>>,
    pub(crate) stored: Vec<StoredRefresh>,
}

#[tonic::async_trait]
impl RefreshStore for FakeRefreshStore {
    async fn put_refresh(
        &self,
        uid: &str,
        conn: &str,
        r: &RefreshRecord,
    ) -> Result<(), VaultError> {
        let call = RefreshCall::Put(uid.into(), conn.into(), r.clone());
        self.calls.lock().unwrap().push(call);
        Ok(())
    }

    async fn delete_refresh(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
        let call = RefreshCall::Delete(uid.into(), conn.into());
        self.calls.lock().unwrap().push(call);
        Ok(())
    }

    async fn list_refresh(&self) -> Result<Vec<StoredRefresh>, VaultError> {
        Ok(self.stored.clone())
    }

    async fn cas_put_refresh(
        &self,
        _: &str,
        _: &str,
        _: &RefreshRecord,
        _: u64,
    ) -> Result<CasWrite, VaultError> {
        Ok(CasWrite::Conflict)
    }

    async fn refresh_version(&self, _: &str, _: &str) -> Result<Option<u64>, VaultError> {
        Ok(None)
    }
}

/// The (user id, connection id) key of [`Kv`].
pub(crate) fn key(uid: &str, conn: &str) -> (String, String) {
    (uid.into(), conn.into())
}

/// What a [`MemVault`] holds: credentials, and refresh records with their KV v2 version.
#[derive(Default)]
pub(crate) struct Kv {
    pub(crate) creds: BTreeMap<(String, String), ApiKeyRecord>,
    pub(crate) refresh: BTreeMap<(String, String), (RefreshRecord, u64)>,
    calls: usize,
}

impl Kv {
    /// A KV v2 write: version 1 for a new key, else the next version.
    pub(crate) fn put_refresh(&mut self, uid: &str, conn: &str, record: RefreshRecord) {
        let version = self.refresh.get(&key(uid, conn)).map_or(0, |e| e.1);
        self.refresh.insert(key(uid, conn), (record, version + 1));
    }

    /// Revoke in the broker's order: the refresh state first, then the credential.
    pub(crate) fn revoke(&mut self, uid: &str, conn: &str) {
        self.refresh.remove(&key(uid, conn));
        self.creds.remove(&key(uid, conn));
    }
}

/// Runs once on the vault state, standing in for a concurrent RPC.
pub(crate) type Hook = Box<dyn FnOnce(&mut Kv) + Send>;

/// An in-memory Vault with KV v2 versions and check-and-set. Its calls are numbered from 0;
/// `hook` `(n, f)` runs `f` just before call `n`.
#[derive(Default)]
pub(crate) struct MemVault {
    pub(crate) kv: Mutex<Kv>,
    pub(crate) hook: Mutex<Option<(usize, Hook)>>,
}

impl MemVault {
    /// The state for the next call, after the hook set for that call.
    fn call(&self) -> MutexGuard<'_, Kv> {
        let mut kv = self.kv.lock().unwrap();
        let mut hook = self.hook.lock().unwrap();
        match hook.take() {
            Some((at, run)) if at == kv.calls => run(&mut kv),
            other => *hook = other,
        }
        kv.calls += 1;
        kv
    }
}

#[tonic::async_trait]
impl CredentialVault for MemVault {
    async fn put(&self, uid: &str, conn: &str, r: &ApiKeyRecord) -> Result<(), VaultError> {
        self.call().creds.insert(key(uid, conn), r.clone());
        Ok(())
    }

    async fn delete(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
        self.call().creds.remove(&key(uid, conn));
        Ok(())
    }
}

#[tonic::async_trait]
impl RefreshStore for MemVault {
    async fn put_refresh(
        &self,
        uid: &str,
        conn: &str,
        r: &RefreshRecord,
    ) -> Result<(), VaultError> {
        self.call().put_refresh(uid, conn, r.clone());
        Ok(())
    }

    async fn delete_refresh(&self, uid: &str, conn: &str) -> Result<(), VaultError> {
        self.call().refresh.remove(&key(uid, conn));
        Ok(())
    }

    async fn list_refresh(&self) -> Result<Vec<StoredRefresh>, VaultError> {
        let kv = self.call();
        let stored = kv
            .refresh
            .iter()
            .map(|((uid, conn), (record, version))| StoredRefresh {
                user_id: uid.clone(),
                connection_id: conn.clone(),
                record: record.clone(),
                version: *version,
            });
        Ok(stored.collect())
    }

    async fn cas_put_refresh(
        &self,
        uid: &str,
        conn: &str,
        r: &RefreshRecord,
        version: u64,
    ) -> Result<CasWrite, VaultError> {
        let mut kv = self.call();
        if kv.refresh.get(&key(uid, conn)).map_or(0, |e| e.1) != version {
            return Ok(CasWrite::Conflict);
        }
        kv.put_refresh(uid, conn, r.clone());
        Ok(CasWrite::Written)
    }

    async fn refresh_version(&self, uid: &str, conn: &str) -> Result<Option<u64>, VaultError> {
        Ok(self.call().refresh.get(&key(uid, conn)).map(|e| e.1))
    }
}

/// One request seen by the fake Vault: method, path, token header, body.
type Seen = Arc<Mutex<Vec<(Method, String, String, String)>>>;

/// Answer of the fake Vault for a request path.
type Answer = Arc<dyn Fn(&str) -> (StatusCode, String) + Send + Sync>;

/// A local fake Vault that records every request and answers `status`.
async fn fake_vault(status: StatusCode) -> (VaultStore, Seen) {
    fake_vault_answering(Arc::new(move |_| (status, String::new()))).await
}

/// A local fake Vault that records every request and answers `answer(path)`.
async fn fake_vault_answering(answer: Answer) -> (VaultStore, Seen) {
    let seen: Seen = Arc::default();
    let log = seen.clone();
    let app = Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, body: String| {
            let token = headers
                .get(VAULT_TOKEN_HEADER)
                .map(|v| v.to_str().unwrap().to_owned());
            let path = uri.path().to_owned();
            let reply = answer(&path);
            log.lock()
                .unwrap()
                .push((method, path, token.unwrap_or_default(), body));
            async move { reply }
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
    let dbg = format!("{store:?} {:?} {:?}", record(), Secret(SECRET.into()));
    assert!(!dbg.contains("vt-secret"), "{dbg}");
    assert!(!dbg.contains(SECRET), "{dbg}");
    assert!(dbg.contains("api.example.test"), "{dbg}");
}

fn refresh_record(expires_at: Option<SystemTime>) -> RefreshRecord {
    RefreshRecord::new("github".into(), Secret(REFRESH.into()), expires_at)
}

#[tokio::test]
async fn refresh_records_live_under_oauth_outside_creds_and_hosts() {
    let (store, seen) = fake_vault(StatusCode::NO_CONTENT).await;
    let at = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    store
        .put_refresh("u1", "c1", &refresh_record(Some(at)))
        .await
        .unwrap();
    store
        .put_refresh("u1", "c2", &refresh_record(None))
        .await
        .unwrap();
    let unsafe_id = store.put_refresh("u1", "../c", &refresh_record(None)).await;
    assert_eq!(unsafe_id, Err(VaultError::InvalidId));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].1, "/v1/secret/data/users/u1/oauth/conn.c1");
    let body: serde_json::Value = serde_json::from_str(&seen[0].3).unwrap();
    let want = serde_json::json!({"data": {
        "listed_id": "github", "refresh_token": REFRESH, "expires_at": 1_700_000_000
    }});
    assert_eq!(body, want);
    let body: serde_json::Value = serde_json::from_str(&seen[1].3).unwrap();
    assert_eq!(body["data"]["expires_at"], serde_json::Value::Null);
}

#[tokio::test]
async fn delete_refresh_removes_every_version_of_the_refresh_record() {
    let (store, seen) = fake_vault(StatusCode::NO_CONTENT).await;
    store.delete_refresh("u1", "c1").await.unwrap();
    let unsafe_id = store.delete_refresh("u1/..", "c1").await;
    assert_eq!(unsafe_id, Err(VaultError::InvalidId));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].0, Method::DELETE);
    assert_eq!(seen[0].1, "/v1/secret/metadata/users/u1/oauth/conn.c1");
}

/// A Vault with users `u1` (one record, one unsafe key) and `u2` (no oauth folder).
fn listing(path: &str) -> (StatusCode, String) {
    let keys = |k: &str| (StatusCode::OK, format!(r#"{{"data":{{"keys":{k}}}}}"#));
    match path {
        "/v1/secret/metadata/users/" => keys(r#"["u1/","u2/","bad.id/","stray"]"#),
        "/v1/secret/metadata/users/u1/oauth/" => keys(r#"["conn.c1","conn.a.b","other"]"#),
        "/v1/secret/data/users/u1/oauth/conn.c1" => (
            StatusCode::OK,
            format!(
                r#"{{"data":{{"data":{{"listed_id":"github","refresh_token":"{REFRESH}","expires_at":null}},"metadata":{{"version":7}}}}}}"#
            ),
        ),
        _ => (StatusCode::NOT_FOUND, String::new()),
    }
}

#[tokio::test]
async fn list_refresh_scopes_each_record_to_the_user_of_its_path() {
    let (store, seen) = fake_vault_answering(Arc::new(listing)).await;
    let listed = store.list_refresh().await.unwrap();
    let want = StoredRefresh {
        user_id: "u1".into(),
        connection_id: "c1".into(),
        record: refresh_record(None),
        version: 7,
    };
    assert_eq!(listed, vec![want]);
    assert_eq!(store.refresh_version("u1", "c1").await, Ok(Some(7)));
    assert_eq!(store.refresh_version("u1", "c9").await, Ok(None));
    let paths: Vec<String> = seen.lock().unwrap().iter().map(|s| s.1.clone()).collect();
    assert!(
        !paths
            .iter()
            .any(|p| p.contains("bad.id") || p.contains("a.b")),
        "{paths:?}"
    );
    let (down, _) = fake_vault(StatusCode::INTERNAL_SERVER_ERROR).await;
    assert_eq!(down.list_refresh().await, Err(VaultError::Unavailable));
}

/// Users `u1` (`c1`, `c2`, `c3`; the read of `c2` fails), `u2` (list fails), `u3` (`c4`).
fn partly_failing(path: &str) -> (StatusCode, String) {
    let keys = |k: &str| (StatusCode::OK, format!(r#"{{"data":{{"keys":{k}}}}}"#));
    let read = |user: &str, conn: &str| {
        let body = format!(
            r#"{{"data":{{"data":{{"listed_id":"{user}-{conn}","refresh_token":"{REFRESH}","expires_at":null}},"metadata":{{"version":1}}}}}}"#
        );
        (StatusCode::OK, body)
    };
    match path {
        "/v1/secret/metadata/users/" => keys(r#"["u1/","u2/","u3/"]"#),
        "/v1/secret/metadata/users/u1/oauth/" => keys(r#"["conn.c1","conn.c2","conn.c3"]"#),
        "/v1/secret/metadata/users/u2/oauth/" => (StatusCode::INTERNAL_SERVER_ERROR, "boom".into()),
        "/v1/secret/metadata/users/u3/oauth/" => keys(r#"["conn.c4"]"#),
        "/v1/secret/data/users/u1/oauth/conn.c2" => {
            (StatusCode::INTERNAL_SERVER_ERROR, "boom".into())
        }
        "/v1/secret/data/users/u1/oauth/conn.c1" => read("u1", "c1"),
        "/v1/secret/data/users/u1/oauth/conn.c3" => read("u1", "c3"),
        "/v1/secret/data/users/u3/oauth/conn.c4" => read("u3", "c4"),
        _ => (StatusCode::NOT_FOUND, String::new()),
    }
}

#[tokio::test]
async fn list_refresh_skips_a_failing_user_or_record_and_keeps_the_rest_in_order() {
    let (store, _) = fake_vault_answering(Arc::new(partly_failing)).await;
    let listed = store.list_refresh().await.unwrap();
    let ids: Vec<(&str, &str)> = listed
        .iter()
        .map(|s| (s.user_id.as_str(), s.connection_id.as_str()))
        .collect();
    assert_eq!(ids, [("u1", "c1"), ("u1", "c3"), ("u3", "c4")]);
}

#[tokio::test]
async fn bounded_map_never_exceeds_the_limit_and_keeps_order() {
    let (live, peak) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let task = |n: usize| {
        let (live, peak) = (live.clone(), peak.clone());
        async move {
            let now = live.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            tokio::task::yield_now().await;
            live.fetch_sub(1, Ordering::SeqCst);
            n * 2
        }
    };
    let out = bounded_map(3, (0..12).collect(), task).await;
    assert_eq!(out, (0..12).map(|n| n * 2).collect::<Vec<_>>());
    assert_eq!(peak.load(Ordering::SeqCst), 3);
}

#[test]
fn refresh_record_debug_redacts_the_token_and_keeps_the_expiry() {
    let at = UNIX_EPOCH + Duration::from_secs(42);
    let record = refresh_record(Some(at));
    assert_eq!(record.expires_at(), Some(at));
    assert!(!format!("{record:?}").contains(REFRESH));
}

#[tokio::test]
async fn check_and_set_writes_send_the_version_and_a_rejected_one_is_a_conflict() {
    let (store, seen) = fake_vault(StatusCode::OK).await;
    let rec = refresh_record(None);
    let got = store.cas_put_refresh("u1", "c1", &rec, 3).await;
    assert_eq!(got, Ok(CasWrite::Written));
    let (_, path, _, body) = seen.lock().unwrap().remove(0);
    assert_eq!(path, "/v1/secret/data/users/u1/oauth/conn.c1");
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["options"], serde_json::json!({"cas": 3}));
    assert_eq!(body["data"]["listed_id"], "github");
    let unsafe_id = store.cas_put_refresh("u1", "../c", &rec, 3).await;
    assert_eq!(unsafe_id, Err(VaultError::InvalidId));
    let (rejecting, _) = fake_vault(StatusCode::BAD_REQUEST).await;
    let got = rejecting.cas_put_refresh("u1", "c1", &rec, 3).await;
    assert_eq!(got, Ok(CasWrite::Conflict));
    let (down, _) = fake_vault(StatusCode::INTERNAL_SERVER_ERROR).await;
    let got = down.cas_put_refresh("u1", "c1", &rec, 3).await;
    assert_eq!(got, Err(VaultError::Unavailable));
}
