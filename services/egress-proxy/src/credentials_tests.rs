//! Vault store tests against a fake local Vault, and the record pin on the
//! service path.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use exec_token::{KeySet, SigningKey};
use guard_proto::guard::v1::KeySet as ProtoKeySet;
use token_verify::keys::KeyState;
use tokio::net::TcpListener;

use crate::credentials::host_index_tests::vault_hosts_body;
use crate::credentials::{
    CredError, Credential, CredentialRecord, CredentialStore, NoCredentials, VaultStore,
};
use crate::proxy::{serve, ProxyState};
use crate::test_util::{
    default_reply, fake_server, http_response, now, raw, test_config, Calls, Harness, SECRET,
};
use crate::vm::route_select::Route;

/// The agent of the guest connections and the one the tests' routes are attached to.
/// The service-path token's agent (`sub`) is also listed.
pub(crate) const TEST_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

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
    } else if let Some(body) = vault_hosts_body(line) {
        http_response("200 OK", "", &body)
    } else if line.contains("/users/u1/hosts/boom.test ") || line.contains("/creds/boom ") {
        http_response("500 Internal Server Error", "", "{}")
    } else {
        http_response("404 Not Found", "", "{}")
    }
}

/// Header names no stored record may inject, in assorted spellings.
const BLOCKED_HEADERS: [&str; 17] = [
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
    "x-execution-token",
    "proxy-authorization",
    "proxy-connection",
    "proxy-",
    "HoSt",
    "Content-LENGTH",
    "PrOxY-Custom",
];

/// A [`VaultStore`] whose records are pinned to `host` and inject `header`, or
/// without one the header their uid spells. Its host index answers `user.gh`.
pub(crate) async fn header_store(header: Option<&str>, host: &str) -> VaultStore {
    let (header, host) = (header.map(str::to_owned), host.to_owned());
    let (addr, _log) = fake_server(move |req| {
        let uid = req.split('/').nth(5).unwrap_or_default();
        let name = header.as_deref().unwrap_or(uid);
        let data = if req.contains("/hosts/") {
            let route = serde_json::json!({
                "handle": "user.gh", "prefixes": [], "agents": [TEST_AGENT, "agent"],
                "unscoped_default": false, "respect_existing_auth": false
            });
            serde_json::json!({ "routes": [route] })
        } else {
            serde_json::json!({ "header": name, "value": SECRET, "host": host })
        };
        let body = serde_json::json!({ "data": { "data": data } });
        http_response("200 OK", "", &body.to_string())
    })
    .await;
    VaultStore::new(&format!("http://{addr}"), "vt-secret".into()).unwrap()
}

pub(crate) async fn store() -> (VaultStore, crate::test_util::Log) {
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
    let found = store.host_routes("u1", "git.test").await.unwrap();
    // A legacy `{handle}` entry lists no agent: nobody may use it (#45 W8).
    let handles: Vec<_> = found
        .iter()
        .map(|r| (r.handle.as_str(), r.agents.len()))
        .collect();
    assert_eq!(handles, [("user.gh", 0)]);
    let first = log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(first.starts_with("get /v1/secret/data/users/u1/hosts/git.test "));
    assert!(first.contains("x-vault-token: vt-secret"));
    let none = store.host_routes("u1", "none.test").await.unwrap();
    assert_eq!(none.len(), 0);
    for host in ["boom.test", "foreign.test"] {
        let err = store.host_routes("u1", host).await.unwrap_err();
        assert_eq!(err, CredError::Unavailable, "{host}");
    }
}

#[tokio::test]
async fn host_index_never_sends_unsafe_segments_to_vault() {
    let (store, log) = store().await;
    for (uid, host) in [("u1", "../x"), ("u/1", "git.test"), ("u1", "[::1]")] {
        assert_eq!(store.host_routes(uid, host).await.unwrap().len(), 0);
    }
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn store_without_an_index_fails_closed() {
    let got = NoCredentials.host_handle("u1", "git.test").await;
    assert_eq!(got.unwrap_err(), CredError::Unavailable);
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
    let record = CredentialRecord::single(cred, None);
    assert!(!format!("{record:?}").contains("s3"));
}

/// A running service listener whose store holds `user.gh` pinned to `host`.
async fn service_harness(host: Option<&str>) -> Harness {
    let store = FakeStore::new("unused.test", "user.gh", SECRET, host);
    // The secret is routed on the host the token names, attached to the token's agent.
    let route = Route {
        handle: "user.gh".into(),
        prefixes: vec![],
        agents: vec!["agent".into()],
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    };
    store
        .routes
        .lock()
        .unwrap()
        .insert("127.0.0.1".into(), vec![route]);
    service_over(store).await
}

/// A running service listener over `store`.
async fn service_over(store: impl CredentialStore + 'static) -> Harness {
    let (upstream, log) = fake_server(default_reply).await;
    let sk = SigningKey::generate("k1");
    let keys = Arc::new(KeyState::new());
    let mut set = KeySet::new();
    set.insert("k1", &sk.public_key_bytes(), 0, now() + 3600);
    keys.replace(set, ProtoKeySet::default());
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

#[tokio::test]
async fn vault_refuses_every_blocked_header_and_allows_the_rest() {
    let store = header_store(None, "127.0.0.1").await;
    for handle in ["user.gh", "conn.gh", "web-search"] {
        for name in BLOCKED_HEADERS {
            let got = store.resolve_record(name, handle).await.unwrap_err();
            assert_eq!(got, CredError::Unavailable, "{name} {handle}");
        }
        for name in ["Authorization", "X-Api-Key", "X-Proxy-Token"] {
            let got = store.resolve_record(name, handle).await.unwrap();
            assert_eq!(got.cred.header, name, "{handle}");
        }
    }
}

/// A token-bearing GET through the service path with `handle`'s record
/// injecting `header`: (status, response, upstream requests).
async fn service_get(header: &str, handle: &str) -> (u16, String, Vec<String>) {
    let h = service_over(header_store(Some(header), "127.0.0.1").await).await;
    let token = h.token_with("p3", "u1", 1, |c| c.cred = handle.into());
    let (status, text) = raw(h.proxy, &h.get(Some(&token))).await;
    let up = h.log.lock().unwrap();
    let up = up.iter().map(|r| r.to_ascii_lowercase()).collect();
    (status, text, up)
}

#[tokio::test]
async fn service_path_refuses_a_record_naming_a_blocked_header() {
    for (name, handle) in [("HoSt", "user.gh"), ("PrOxY-Custom", "conn.gh")] {
        let (status, text, up) = service_get(name, handle).await;
        assert_eq!(status, 502, "{name} {handle} {text}");
        let reason = r#"{"reason":"credential_unavailable"}"#;
        assert!(text.contains(reason), "{name}: {text}");
        assert!(!text.contains("sekret") && up.is_empty(), "{name}: {up:?}");
    }
}

#[tokio::test]
async fn service_path_injects_a_header_that_is_not_blocked() {
    let (status, text, up) = service_get("X-Api-Key", "user.gh").await;
    assert_eq!(status, 200, "{text}");
    assert!(up[0].contains("x-api-key: bearer sekret"), "{up:?}");
}

/// Fake store for proxy tests: one record and a host index, counting reads of each.
/// A host in `routes` answers those routes; every handle they name resolves to
/// `Bearer fake-<handle>` (the `handle` record keeps `value`).
pub(crate) struct FakeStore {
    pub(crate) index: Mutex<HashMap<String, Result<Option<String>, CredError>>>,
    pub(crate) routes: Mutex<HashMap<String, Vec<Route>>>,
    pub(crate) handle: &'static str,
    pub(crate) record_host: Option<String>,
    pub(crate) record_header: &'static str,
    /// Agents of the default route the legacy index entry stands for here; empty is what a real
    /// legacy entry means (nobody, #45 W8).
    pub(crate) index_agents: Vec<String>,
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
            routes: Mutex::default(),
            handle,
            record_host: host.map(str::to_owned),
            record_header: "Authorization",
            index_agents: vec![TEST_AGENT.to_owned(), "agent".to_owned()],
            value,
            index_reads: AtomicUsize::new(0),
            record_reads: AtomicUsize::new(0),
        }
    }

    fn value_of(&self, handle: &str) -> Option<String> {
        if handle == self.handle {
            return Some(self.value.into());
        }
        let routes = self.routes.lock().unwrap();
        let named = routes.values().flatten().any(|r| r.handle == handle);
        named.then(|| format!("Bearer fake-{handle}"))
    }
}

/// The store's legacy `{handle}` index, answered through the trait's default `host_routes`.
struct Legacy<'a>(&'a FakeStore);

#[tonic::async_trait]
impl CredentialStore for Legacy<'_> {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        self.0.resolve(uid, handle).await
    }

    async fn host_handle(&self, uid: &str, host: &str) -> Result<Option<String>, CredError> {
        self.0.host_handle(uid, host).await
    }
}

#[tonic::async_trait]
impl CredentialStore for FakeStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        Ok(self.resolve_record(uid, handle).await?.cred)
    }

    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        self.record_reads.fetch_add(1, Ordering::SeqCst);
        let value = self.value_of(handle).filter(|_| uid == "u1");
        let value = value.ok_or(CredError::NotOwned)?;
        let header = self.record_header.into();
        let cred = Credential { header, value };
        let host = self.record_host.clone();
        Ok(CredentialRecord::single(cred, host))
    }

    async fn host_handle(&self, _uid: &str, host: &str) -> Result<Option<String>, CredError> {
        self.index_reads.fetch_add(1, Ordering::SeqCst);
        let index = self.index.lock().unwrap();
        index.get(host).cloned().unwrap_or(Ok(None))
    }

    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        let found = self.routes.lock().unwrap().get(host).cloned();
        let Some(routes) = found else {
            let routes = Legacy(self).host_routes(uid, host).await?;
            let agents = &self.index_agents;
            return Ok(routes
                .into_iter()
                .map(|r| Route {
                    agents: agents.clone(),
                    ..r
                })
                .collect());
        };
        self.index_reads.fetch_add(1, Ordering::SeqCst);
        Ok(routes)
    }
}

/// A route of `handle` on the test host, attached to `agents` (empty: no agent).
fn host_route(handle: &str, agents: &[&str]) -> Route {
    Route {
        handle: handle.into(),
        prefixes: vec![],
        agents: agents.iter().map(ToString::to_string).collect(),
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    }
}

/// The status of a service-path GET from agent `sub` with `cred`, over a store with `routes` on
/// `127.0.0.1` and records for every handle they name (and for `conn.c1`); with the upstream log.
async fn attached_get(routes: Vec<Route>, sub: &str, cred: &str) -> (u16, String, usize) {
    let store = FakeStore::new("unused.test", "conn.c1", SECRET, Some("127.0.0.1"));
    store
        .routes
        .lock()
        .unwrap()
        .insert("127.0.0.1".into(), routes);
    let h = service_over(store).await;
    let token = h.token_with("a1", "u1", 1, |c| {
        c.cred = cred.into();
        c.sub = sub.into();
    });
    let (status, text) = raw(h.proxy, &h.get(Some(&token))).await;
    let sent = h.log.lock().unwrap().len();
    (status, text, sent)
}

#[tokio::test]
async fn a_user_secret_goes_only_to_an_agent_it_is_attached_to() {
    let attached = || vec![host_route("user.gh", &["agent-a"])];
    let (status, text, sent) = attached_get(attached(), "agent-a", "user.gh").await;
    assert_eq!((status, sent), (200, 1), "{text}");
    let (status, text, sent) = attached_get(attached(), "agent-b", "user.gh").await;
    assert_eq!((status, sent), (403, 0), "{text}");
    // The Guard's code for the same condition.
    assert!(
        text.contains(r#"{"reason":"secret_not_attached_to_you"}"#),
        "{text}"
    );
    assert!(!text.contains("sekret"), "{text}");
    // Empty list: no agent (#45 W8), whoever asks.
    let none = || vec![host_route("user.gh", &[])];
    for agent in ["agent-a", "agent-b"] {
        let (status, text, sent) = attached_get(none(), agent, "user.gh").await;
        assert_eq!((status, sent), (403, 0), "{agent}: {text}");
        assert!(
            text.contains(r#"{"reason":"secret_not_attached_to_you"}"#),
            "{text}"
        );
    }
}

#[tokio::test]
async fn a_user_secret_with_no_route_on_the_host_fails_closed() {
    let other = vec![host_route("user.other", &[])];
    let (status, text, sent) = attached_get(other, "agent-a", "user.gh").await;
    assert_eq!((status, sent), (403, 0), "{text}");
    // No route is index drift, told apart from "not attached".
    assert!(
        text.contains(r#"{"reason":"credential_not_owned"}"#),
        "{text}"
    );
    let (status, text, sent) = attached_get(vec![], "agent-a", "user.gh").await;
    assert_eq!((status, sent), (403, 0), "{text}");
}

/// A route of `user.gh` on the test host with path prefixes `prefixes`, for the token's agent.
fn prefixed_route(prefixes: &[&str]) -> Route {
    Route {
        prefixes: prefixes.iter().map(ToString::to_string).collect(),
        ..host_route("user.gh", &["agent"])
    }
}

/// As [`attached_get`], for a token whose destination path is `path`.
async fn prefixed_get(routes: Vec<Route>, path: &str) -> (u16, String, usize) {
    let store = FakeStore::new("unused.test", "conn.c1", SECRET, Some("127.0.0.1"));
    store
        .routes
        .lock()
        .unwrap()
        .insert("127.0.0.1".into(), routes);
    let h = service_over(store).await;
    let token = h.token_with("a1", "u1", 1, |c| {
        c.cred = "user.gh".into();
        c.dst.path_prefix = path.into();
    });
    let request = h.get_at("127.0.0.1", path, &token);
    let (status, text) = raw(h.proxy, &request).await;
    let sent = h.log.lock().unwrap().len();
    (status, text, sent)
}

#[tokio::test]
async fn a_user_secret_is_not_injected_outside_its_path_prefixes() {
    let routes = || vec![prefixed_route(&["/v1/items"])];
    let (status, text, sent) = prefixed_get(routes(), "/v1/items/42").await;
    assert_eq!((status, sent), (200, 1), "{text}");
    for path in ["/v1/other", "/v1/itemsx", "/v1", "/"] {
        let (status, text, sent) = prefixed_get(routes(), path).await;
        assert_eq!((status, sent), (403, 0), "{path}: {text}");
        assert!(
            text.contains(r#"{"reason":"secret_prefix_mismatch"}"#),
            "{path}: {text}"
        );
        assert!(!text.contains("sekret"), "{text}");
    }
    // No prefixes: the whole host, as before.
    let (status, text, sent) = prefixed_get(vec![prefixed_route(&[])], "/v1/other").await;
    assert_eq!((status, sent), (200, 1), "{text}");
}

#[tokio::test]
async fn handles_that_are_not_user_secrets_skip_the_attachment_check() {
    // `conn.` handles and the Guard's own tokens never had routes.
    let none: Vec<Route> = vec![];
    let (status, text, sent) = attached_get(none.clone(), "agent-a", "conn.c1").await;
    assert_eq!((status, sent), (200, 1), "{text}");
    let system = "00000000000000000000000000";
    let routed = vec![host_route("user.gh", &["agent-a"])];
    let (status, text, sent) = attached_get(routed.clone(), system, "conn.c1").await;
    assert_eq!((status, sent), (200, 1), "{text}");
    // The Guard's own tokens (all-zero subject, MCP introspection) are not agent calls.
    let (status, text, sent) = attached_get(routed, system, "user.gh").await;
    assert_eq!((status, sent), (200, 1), "{text}");
}
