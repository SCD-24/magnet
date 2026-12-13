//! Host index tests: the shared fixture, malformed documents, and the answer cache.

use std::sync::atomic::{AtomicUsize, Ordering};

use crate::credentials::{
    CredError, Credential, CredentialStore, HostDoc, HostIndexCache, INDEX_CACHE_MAX, INDEX_TTL,
};
use crate::credentials_tests::store;
use crate::vm::route_select::{eligible, select, Route};

const FIXTURE: &str = include_str!("../../../../packages/api-contract/src/host-index.fixture.json");

/// Host documents served for `/users/u1/hosts/<name>.rt `: `name` picks the body.
pub(crate) fn vault_hosts_body(line: &str) -> Option<String> {
    let name = line
        .split("/users/u1/hosts/")
        .nth(1)?
        .split(".rt ")
        .next()?;
    if let Some(key) = name.strip_prefix("fx_") {
        let all: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let doc = all.get(key)?;
        return Some(format!(r#"{{"data":{{"data":{doc}}}}}"#));
    }
    let doc = match name {
        "routed" => {
            r#"{"handle":"user.top","routes":[{"handle":"user.a","prefixes":["/r/x"],"agents":["a1"],"unscoped_default":true,"respect_existing_auth":true}]}"#
        }
        "legacy" => r#"{"handle":"user.gh"}"#,
        "badjson" => r"[1]",
        "badtype" => {
            r#"{"routes":[{"handle":"user.a","prefixes":"/x","agents":[],"unscoped_default":false,"respect_existing_auth":false}]}"#
        }
        "nohandle" => {
            r#"{"routes":[{"handle":"","prefixes":[],"agents":[],"unscoped_default":false,"respect_existing_auth":false}]}"#
        }
        "unsafe" => {
            r#"{"routes":[{"handle":"user.../x","prefixes":[],"agents":[],"unscoped_default":false,"respect_existing_auth":false}]}"#
        }
        "foreign" => {
            r#"{"routes":[{"handle":"h1","prefixes":[],"agents":[],"unscoped_default":false,"respect_existing_auth":false}]}"#
        }
        "empty" => r#"{"routes":[],"generation":7}"#,
        "emptyhandle" => r#"{"handle":"user.a","routes":[]}"#,
        "nothing" => r"{}",
        "nine" => return Some(prefix_doc(&["/p"; 9])),
        "slash" => return Some(prefix_doc(&["/a/"])),
        "bare" => return Some(prefix_doc(&["/"])),
        "gap" => return Some(prefix_doc(&["/a//b"])),
        "relative" => return Some(prefix_doc(&["a"])),
        "eight" => return Some(prefix_doc(&["/p"; 8])),
        _ => return None,
    };
    Some(format!(r#"{{"data":{{"data":{doc}}}}}"#))
}

fn prefix_doc(prefixes: &[&str]) -> String {
    let list = serde_json::to_string(prefixes).unwrap();
    let route = format!(
        r#"{{"handle":"user.a","prefixes":{list},"agents":[],"unscoped_default":false,"respect_existing_auth":false}}"#
    );
    format!(r#"{{"data":{{"data":{{"routes":[{route}]}}}}}}"#)
}

fn fixture_routes(key: &str) -> Result<Vec<Route>, CredError> {
    let all: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
    let doc: HostDoc = serde_json::from_value(all[key].clone()).unwrap();
    doc.into_routes()
}

#[test]
fn fixture_shapes_parse_to_routes() {
    let legacy = fixture_routes("legacy").unwrap();
    let no_agents_default = Route {
        handle: "user.github-pat".into(),
        prefixes: vec![],
        agents: vec![],
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    };
    assert_eq!(legacy, vec![no_agents_default]);
    let routed = fixture_routes("routed").unwrap();
    let handles: Vec<_> = routed.iter().map(|r| r.handle.as_str()).collect();
    assert_eq!(
        handles,
        ["user.github-default", "user.github-magnet"],
        "routes only"
    );
    assert_eq!(routed[1].prefixes, ["/repos/scd-24/magnet"]);
    assert_eq!(routed[1].agents, ["agent-1"]);
    assert!(routed[1].respect_existing_auth && !routed[1].unscoped_default);
    let bare = fixture_routes("routed_without_handle").unwrap();
    assert_eq!(bare.len(), 1);
    assert!(bare[0].unscoped_default);
}

#[tokio::test]
async fn vault_parses_both_shapes_and_fails_closed_on_malformed() {
    let (store, _log) = store().await;
    let routes = store.host_routes("u1", "routed.rt").await.unwrap();
    assert_eq!(routes.len(), 1);
    assert_eq!(routes[0].handle, "user.a");
    let legacy = store.host_routes("u1", "legacy.rt").await.unwrap();
    assert_eq!(legacy.len(), 1);
    assert!(legacy[0].agents.is_empty() && legacy[0].prefixes.is_empty());
    assert_eq!(store.host_routes("u1", "none.test").await.unwrap(), vec![]);
    // The placeholder left when the last route was removed: no route, not an error.
    assert_eq!(store.host_routes("u1", "empty.rt").await.unwrap(), vec![]);
    let eight = store.host_routes("u1", "eight.rt").await.unwrap();
    assert_eq!(eight[0].prefixes.len(), 8);
    let bad = [
        "badjson",
        "badtype",
        "nohandle",
        "unsafe",
        "foreign",
        "emptyhandle",
        "nothing",
        "nine",
        "slash",
        "bare",
        "gap",
        "relative",
    ];
    for name in bad {
        let got = store.host_routes("u1", &format!("{name}.rt")).await;
        assert_eq!(got.unwrap_err(), CredError::Unavailable, "{name}");
    }
}

#[tokio::test]
async fn a_legacy_handle_entry_lists_no_agent_so_nobody_may_use_it() {
    let (store, _log) = store().await;
    let legacy = store.host_routes("u1", "legacy.rt").await.unwrap();
    assert_eq!(legacy.len(), 1);
    assert_eq!(legacy[0].agents.len(), 0);
    for agent in [Some("a1"), None] {
        assert!(!eligible(&legacy[0], agent, false));
        assert!(select(&legacy, agent, false, "legacy.rt", "/").is_none());
    }
}

#[tokio::test]
async fn host_routes_never_sends_unsafe_segments_to_vault() {
    let (store, log) = store().await;
    for (uid, host) in [("u1", "../x"), ("u/1", "git.test"), ("u1", "[::1]")] {
        assert_eq!(store.host_routes(uid, host).await.unwrap(), vec![]);
    }
    assert!(log.lock().unwrap().is_empty());
}

/// Index with one entry (`hit.test`) and one failing host, counting reads.
#[derive(Default)]
struct CountingIndex(AtomicUsize);

#[tonic::async_trait]
impl CredentialStore for CountingIndex {
    async fn resolve(&self, _uid: &str, _handle: &str) -> Result<Credential, CredError> {
        Err(CredError::NotOwned)
    }

    async fn host_routes(&self, _uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        match host {
            "hit.test" => Ok(vec![super::default_route("user.gh".into())]),
            "boom.test" => Err(CredError::Unavailable),
            _ => Ok(vec![]),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn index_cache_reuses_answers_for_its_ttl_and_never_errors() {
    let (index, cache) = (CountingIndex::default(), HostIndexCache::default());
    let reads = || index.0.load(Ordering::SeqCst);
    for _ in 0..2 {
        let hit = cache.lookup_routes(&index, "u1", "hit.test").await.unwrap();
        assert_eq!(hit[0].handle, "user.gh");
        let none = cache
            .lookup_routes(&index, "u1", "none.test")
            .await
            .unwrap();
        assert_eq!(none.len(), 0);
    }
    assert_eq!(reads(), 2);
    let _ = cache.lookup_routes(&index, "u2", "hit.test").await.unwrap();
    assert_eq!(reads(), 3, "keyed per user");
    for _ in 0..2 {
        let err = cache
            .lookup_routes(&index, "u1", "boom.test")
            .await
            .unwrap_err();
        assert_eq!(err, CredError::Unavailable);
    }
    assert_eq!(reads(), 5, "errors are not cached");
    tokio::time::advance(INDEX_TTL).await;
    let _ = cache.lookup_routes(&index, "u1", "hit.test").await.unwrap();
    assert_eq!(reads(), 6, "expired");
}

/// Serves a fixed route list for `routes.test`, counting reads.
struct RouteIndex(AtomicUsize);

#[tonic::async_trait]
impl CredentialStore for RouteIndex {
    async fn resolve(&self, _uid: &str, _handle: &str) -> Result<Credential, CredError> {
        Err(CredError::NotOwned)
    }

    async fn host_routes(&self, _uid: &str, _host: &str) -> Result<Vec<Route>, CredError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        fixture_routes("routed")
    }
}

#[tokio::test(start_paused = true)]
async fn index_cache_stores_route_lists_for_its_ttl() {
    let (index, cache) = (RouteIndex(AtomicUsize::new(0)), HostIndexCache::default());
    for _ in 0..2 {
        let routes = cache.lookup_routes(&index, "u1", "routes.test").await;
        assert_eq!(routes.unwrap().len(), 2);
    }
    assert_eq!(index.0.load(Ordering::SeqCst), 1);
    tokio::time::advance(INDEX_TTL).await;
    let _ = cache
        .lookup_routes(&index, "u1", "routes.test")
        .await
        .unwrap();
    assert_eq!(index.0.load(Ordering::SeqCst), 2, "expired");
}

#[tokio::test]
async fn route_cache_is_bounded() {
    let (index, cache) = (RouteIndex(AtomicUsize::new(0)), HostIndexCache::default());
    for i in 0..=INDEX_CACHE_MAX {
        let _ = cache
            .lookup_routes(&index, "u1", &format!("h{i}.test"))
            .await;
    }
    assert!(cache.len() <= INDEX_CACHE_MAX && !cache.is_empty());
}

#[tokio::test]
async fn index_cache_is_bounded() {
    let (index, cache) = (CountingIndex::default(), HostIndexCache::default());
    for i in 0..=INDEX_CACHE_MAX {
        let _ = cache
            .lookup_routes(&index, "u1", &format!("h{i}.test"))
            .await;
    }
    assert!(cache.len() <= INDEX_CACHE_MAX && !cache.is_empty());
}

#[tokio::test]
async fn fixture_documents_parse_through_the_vault_store() {
    let (store, _log) = store().await;
    let legacy = store.host_routes("u1", "fx_legacy.rt").await.unwrap();
    let handles: Vec<_> = legacy.iter().map(|r| r.handle.as_str()).collect();
    assert_eq!(handles, ["user.github-pat"]);
    let routed = store.host_routes("u1", "fx_routed.rt").await.unwrap();
    let handles: Vec<_> = routed.iter().map(|r| r.handle.as_str()).collect();
    assert_eq!(handles, ["user.github-default", "user.github-magnet"]);
    let bare = store.host_routes("u1", "fx_routed_without_handle.rt").await;
    assert_eq!(bare.unwrap().len(), 1);
}
