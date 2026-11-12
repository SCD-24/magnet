//! Vault store tests against a fake local Vault, and the record pin on the
//! service path.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use exec_token::{KeySet, SigningKey};
use guard_proto::guard::v1::KeySet as ProtoKeySet;
use token_verify::keys::KeyState;
use tokio::net::TcpListener;

use crate::credentials::{
    CredError, Credential, CredentialRecord, CredentialStore, HostIndexCache, NoCredentials,
    VaultStore, INDEX_CACHE_MAX, INDEX_TTL,
};
use crate::proxy::{serve, ProxyState};
use crate::test_util::{
    default_reply, fake_server, http_response, now, raw, test_config, Calls, Harness, SECRET,
};

const SECRET_JSON: &str = r#"{"data":{"data":{"header":"Authorization","value":"Bearer s3"}}}"#;
const PINNED_JSON: &str =
    r#"{"data":{"data":{"header":"Authorization","value":"Bearer s3","host":"Pinned.test"}}}"#;
const BLANK_HOST_JSON: &str =
    r#"{"data":{"data":{"header":"Authorization","value":"Bearer s3","host":""}}}"#;

fn vault_reply(req: &str) -> String {
    let line = req.lines().next().unwrap_or_default();
    if line.contains("/users/u1/creds/h1 ") {
        http_response("200 OK", "", SECRET_JSON)
    } else if line.contains("/users/u1/creds/user.gh ") {
        http_response("200 OK", "", PINNED_JSON)
    } else if line.contains("/users/u1/creds/user.blank ") {
        http_response("200 OK", "", BLANK_HOST_JSON)
    } else if line.contains("/users/u1/hosts/git.test ") {
        http_response("200 OK", "", r#"{"data":{"data":{"handle":"user.gh"}}}"#)
    } else if line.contains("/users/u1/hosts/foreign.test ") {
        http_response("200 OK", "", r#"{"data":{"data":{"handle":"h1"}}}"#)
    } else if line.contains("/users/u1/hosts/boom.test ") || line.contains("/creds/boom ") {
        http_response("500 Internal Server Error", "", "{}")
    } else {
        http_response("404 Not Found", "", "{}")
    }
}

async fn store() -> (VaultStore, crate::test_util::Log) {
    let (addr, log) = fake_server(vault_reply).await;
    let store = VaultStore::new(&format!("http://{addr}/"), "vt-secret".into()).unwrap();
    (store, log)
}

#[tokio::test]
async fn resolves_and_sends_vault_token() {
    let (store, log) = store().await;
    let cred = store.resolve("u1", "h1").await.unwrap();
    assert_eq!(cred.header, "Authorization");
    assert_eq!(cred.value, "Bearer s3");
    let req = log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(req.starts_with("get /v1/secret/data/users/u1/creds/h1 "));
    assert!(req.contains("x-vault-token: vt-secret"));
}

#[tokio::test]
async fn error_mapping_table() {
    let (store, _log) = store().await;
    let cases = [
        ("u2", "h1", CredError::NotOwned),
        ("u1", "boom", CredError::Unavailable),
        ("u1", "../x", CredError::NotOwned),
        ("u1/..", "h1", CredError::NotOwned),
        ("", "h1", CredError::NotOwned),
    ];
    for (uid, handle, want) in cases {
        let got = store.resolve(uid, handle).await.unwrap_err();
        assert_eq!(got, want, "{uid} {handle}");
    }
}

#[tokio::test]
async fn invalid_segments_never_reach_vault() {
    let (store, log) = store().await;
    let _ = store.resolve("u1", "a/b").await;
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn dotted_handle_allowed_but_dot_segments_rejected() {
    let (store, log) = store().await;
    let got = store.resolve("u1", "github.com").await.unwrap_err();
    assert_eq!(got, CredError::NotOwned);
    assert_eq!(log.lock().unwrap().len(), 1);
    for h in ["..", ".", ""] {
        assert_eq!(
            store.resolve("u1", h).await.unwrap_err(),
            CredError::NotOwned
        );
    }
    assert_eq!(log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn unreachable_vault_fails_closed() {
    let store = VaultStore::new("http://127.0.0.1:1", "t".into()).unwrap();
    let got = store.resolve("u1", "h1").await.unwrap_err();
    assert_eq!(got, CredError::Unavailable);
}

#[tokio::test]
async fn record_carries_its_pinned_host() {
    let (store, _log) = store().await;
    let pinned = store.resolve_record("u1", "user.gh").await.unwrap();
    assert_eq!(pinned.cred.value, "Bearer s3");
    assert_eq!(pinned.host.as_deref(), Some("Pinned.test"));
    assert!(pinned.allows("pinned.TEST.") && !pinned.allows("other.test"));
    let open = store.resolve_record("u1", "h1").await.unwrap();
    assert_eq!(open.host, None);
    assert!(open.allows("any.test"));
    let blank = store.resolve_record("u1", "user.blank").await;
    assert_eq!(blank.unwrap_err(), CredError::Unavailable);
}

#[tokio::test]
async fn host_index_lookup_table() {
    let (store, log) = store().await;
    let found = store.host_handle("u1", "git.test").await.unwrap();
    assert_eq!(found.as_deref(), Some("user.gh"));
    let first = log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(first.starts_with("get /v1/secret/data/users/u1/hosts/git.test "));
    assert!(first.contains("x-vault-token: vt-secret"));
    assert_eq!(store.host_handle("u1", "none.test").await.unwrap(), None);
    for host in ["boom.test", "foreign.test"] {
        let err = store.host_handle("u1", host).await.unwrap_err();
        assert_eq!(err, CredError::Unavailable, "{host}");
    }
}

#[tokio::test]
async fn host_index_never_sends_unsafe_segments_to_vault() {
    let (store, log) = store().await;
    for (uid, host) in [("u1", "../x"), ("u/1", "git.test"), ("u1", "[::1]")] {
        assert_eq!(store.host_handle(uid, host).await.unwrap(), None);
    }
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn store_without_an_index_fails_closed() {
    let got = NoCredentials.host_handle("u1", "git.test").await;
    assert_eq!(got.unwrap_err(), CredError::Unavailable);
}

/// Index with one entry (`hit.test`) and one failing host, counting reads.
#[derive(Default)]
struct CountingIndex(AtomicUsize);

#[tonic::async_trait]
impl CredentialStore for CountingIndex {
    async fn resolve(&self, _uid: &str, _handle: &str) -> Result<Credential, CredError> {
        Err(CredError::NotOwned)
    }

    async fn host_handle(&self, _uid: &str, host: &str) -> Result<Option<String>, CredError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        match host {
            "hit.test" => Ok(Some("user.gh".into())),
            "boom.test" => Err(CredError::Unavailable),
            _ => Ok(None),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn index_cache_reuses_answers_for_its_ttl_and_never_errors() {
    let (index, cache) = (CountingIndex::default(), HostIndexCache::default());
    let reads = || index.0.load(Ordering::SeqCst);
    for _ in 0..2 {
        let hit = cache.lookup(&index, "u1", "hit.test").await.unwrap();
        assert_eq!(hit.as_deref(), Some("user.gh"));
        assert_eq!(cache.lookup(&index, "u1", "none.test").await.unwrap(), None);
    }
    assert_eq!(reads(), 2);
    let _ = cache.lookup(&index, "u2", "hit.test").await.unwrap();
    assert_eq!(reads(), 3, "keyed per user");
    for _ in 0..2 {
        let err = cache.lookup(&index, "u1", "boom.test").await.unwrap_err();
        assert_eq!(err, CredError::Unavailable);
    }
    assert_eq!(reads(), 5, "errors are not cached");
    tokio::time::advance(INDEX_TTL).await;
    let _ = cache.lookup(&index, "u1", "hit.test").await.unwrap();
    assert_eq!(reads(), 6, "expired");
}

#[tokio::test]
async fn index_cache_is_bounded() {
    let (index, cache) = (CountingIndex::default(), HostIndexCache::default());
    for i in 0..=INDEX_CACHE_MAX {
        let _ = cache.lookup(&index, "u1", &format!("h{i}.test")).await;
    }
    assert!(cache.len() <= INDEX_CACHE_MAX && !cache.is_empty());
}

#[test]
fn debug_output_hides_secrets() {
    let store = VaultStore::new("http://v", "vt-secret".into()).unwrap();
    assert!(!format!("{store:?}").contains("vt-secret"));
    let cred = crate::credentials::Credential {
        header: "Authorization".into(),
        value: "Bearer s3".into(),
    };
    assert!(!format!("{cred:?}").contains("s3"));
    let record = crate::credentials::CredentialRecord { cred, host: None };
    assert!(!format!("{record:?}").contains("s3"));
}

/// A running service listener whose store holds `user.gh` pinned to `host`.
async fn service_harness(host: Option<&str>) -> Harness {
    let (upstream, log) = fake_server(default_reply).await;
    let sk = SigningKey::generate("k1");
    let keys = Arc::new(KeyState::new());
    let mut set = KeySet::new();
    set.insert("k1", &sk.public_key_bytes(), 0, now() + 3600);
    keys.replace(set, ProtoKeySet::default());
    let store = FakeStore::new("unused.test", "user.gh", SECRET, host);
    let state =
        ProxyState::with_config(keys, Arc::new(store), HashSet::new(), test_config(upstream));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, Arc::new(state)));
    let calls = Calls::default();
    let vm = proxy;
    Harness {
        proxy,
        vm,
        upstream,
        log,
        calls,
        sk,
    }
}

#[tokio::test]
async fn service_path_enforces_the_record_pin_before_upstream() {
    let h = service_harness(Some("other.test")).await;
    let req = h.get(Some(
        &h.token_with("p1", "u1", 1, |c| c.cred = "user.gh".into()),
    ));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403, "{text}");
    assert!(
        text.contains(r#"{"reason":"credential_host_mismatch"}"#),
        "{text}"
    );
    assert!(h.log.lock().unwrap().is_empty());

    for pin in [Some("127.0.0.1"), None] {
        let h = service_harness(pin).await;
        let req = h.get(Some(
            &h.token_with("p2", "u1", 1, |c| c.cred = "user.gh".into()),
        ));
        let (status, text) = raw(h.proxy, &req).await;
        assert_eq!(status, 200, "{pin:?} {text}");
        let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
        assert!(up.contains("authorization: bearer sekret"), "{up}");
    }
}

/// Fake store for proxy tests: one record and a host index, counting reads of each.
pub(crate) struct FakeStore {
    pub(crate) index: Mutex<HashMap<String, Result<Option<String>, CredError>>>,
    pub(crate) handle: &'static str,
    pub(crate) record_host: Option<String>,
    pub(crate) record_header: &'static str,
    pub(crate) value: &'static str,
    pub(crate) index_reads: AtomicUsize,
    pub(crate) record_reads: AtomicUsize,
}

impl FakeStore {
    /// The `handle` record holds `value` with `host` pin; the index maps
    /// `indexed_host` to it.
    pub(crate) fn new(
        indexed_host: &str,
        handle: &'static str,
        value: &'static str,
        host: Option<&str>,
    ) -> Self {
        let entry = (indexed_host.to_owned(), Ok(Some(handle.to_owned())));
        Self {
            index: Mutex::new(HashMap::from([entry])),
            handle,
            record_host: host.map(str::to_owned),
            record_header: "Authorization",
            value,
            index_reads: AtomicUsize::new(0),
            record_reads: AtomicUsize::new(0),
        }
    }
}

#[tonic::async_trait]
impl CredentialStore for FakeStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        Ok(self.resolve_record(uid, handle).await?.cred)
    }

    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        self.record_reads.fetch_add(1, Ordering::SeqCst);
        if uid != "u1" || handle != self.handle {
            return Err(CredError::NotOwned);
        }
        let header = self.record_header.into();
        let value = self.value.into();
        let cred = Credential { header, value };
        let host = self.record_host.clone();
        Ok(CredentialRecord { cred, host })
    }

    async fn host_handle(&self, _uid: &str, host: &str) -> Result<Option<String>, CredError> {
        self.index_reads.fetch_add(1, Ordering::SeqCst);
        let index = self.index.lock().unwrap();
        index.get(host).cloned().unwrap_or(Ok(None))
    }
}
