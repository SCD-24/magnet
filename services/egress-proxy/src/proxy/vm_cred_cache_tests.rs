//! The credential record cache of intercepted requests: on its own with a
//! counting store, then wired behind the checks of an intercepted request.

use super::vm_cred_cache::{CredCache, RECORD_CACHE_MAX, RECORD_TTL};
use super::vm_intercept_tests::{
    assert_has, assert_status, connect, intercepted, rig, rig_cfg, seen, through, Rig,
    FAKE_SECRET_LOWER, HANDLE, MISMATCH, SPOOFY_GET, UP, V2_AGENT,
};
use super::ProxyConfig;
use crate::credentials::{CredError, Credential, CredentialStore};
use crate::vm::policy::HostList;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Answers `uid/handle` as the value, counting reads; `nobody` owns nothing
/// and `down` is a store failure.
#[derive(Default)]
struct Echo {
    reads: AtomicUsize,
}

impl Echo {
    fn reads(&self) -> usize {
        self.reads.load(Ordering::SeqCst)
    }
}

#[tonic::async_trait]
impl CredentialStore for Echo {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        match uid {
            "nobody" => Err(CredError::NotOwned),
            "down" => Err(CredError::Unavailable),
            _ => Ok(Credential {
                header: "Authorization".into(),
                value: format!("{uid}/{handle}"),
            }),
        }
    }
}

async fn value(cache: &CredCache, store: &Echo, uid: &str, handle: &str) -> String {
    let record = cache.lookup(store, uid, handle).await.unwrap();
    record.cred.value.clone()
}

#[tokio::test]
async fn one_read_per_user_and_handle_and_never_another_users_record() {
    let (cache, store) = (CredCache::default(), Echo::default());
    assert_eq!(value(&cache, &store, "u1", "user.a").await, "u1/user.a");
    assert_eq!(value(&cache, &store, "u1", "user.a").await, "u1/user.a");
    assert_eq!(store.reads(), 1);
    assert_eq!(value(&cache, &store, "u2", "user.a").await, "u2/user.a");
    assert_eq!(value(&cache, &store, "u1", "user.b").await, "u1/user.b");
    assert_eq!(store.reads(), 3);
}

#[tokio::test]
async fn missing_records_and_store_errors_are_not_kept() {
    let (cache, store) = (CredCache::default(), Echo::default());
    for _ in 0..2 {
        let missing = cache.lookup(&store, "nobody", "user.a").await;
        assert_eq!(missing.unwrap_err(), CredError::NotOwned);
        let down = cache.lookup(&store, "down", "user.a").await;
        assert_eq!(down.unwrap_err(), CredError::Unavailable);
    }
    assert_eq!(store.reads(), 4);
    assert_eq!(cache.len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_record_is_read_again_once_the_ttl_passes_and_the_stale_one_dropped() {
    let (cache, store) = (CredCache::default(), Echo::default());
    value(&cache, &store, "u1", "user.a").await;
    tokio::time::advance(RECORD_TTL / 2).await;
    value(&cache, &store, "u1", "user.a").await;
    assert_eq!(store.reads(), 1);
    tokio::time::advance(RECORD_TTL / 2).await;
    value(&cache, &store, "u2", "user.a").await;
    assert_eq!(cache.len(), 1, "storing drops the stale record");
    value(&cache, &store, "u1", "user.a").await;
    assert_eq!(store.reads(), 3);
}

#[tokio::test]
async fn the_cache_never_holds_more_than_its_bound() {
    let (cache, store) = (CredCache::default(), Echo::default());
    for n in 0..=RECORD_CACHE_MAX {
        value(&cache, &store, &format!("u{n}"), "user.a").await;
    }
    assert!(cache.len() <= RECORD_CACHE_MAX, "{}", cache.len());
}

fn record_reads(r: &Rig) -> usize {
    r.store.record_reads.load(Ordering::SeqCst)
}

#[tokio::test]
async fn repeated_intercepted_requests_read_the_record_once() {
    let r = rig().await;
    assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
    assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
    assert_eq!(record_reads(&r), 1);
    for up in seen(&r.log) {
        assert_has(&up, format!("authorization: {FAKE_SECRET_LOWER}"));
    }
}

#[tokio::test]
async fn another_user_on_the_same_host_reads_its_own_record() {
    let r = rig().await;
    assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
    let other = "MAGNET-VM 2 VM01 u2\r\nMAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW\r\n";
    let text = through(r.vm, other, &r.proxy_root, SPOOFY_GET).await;
    assert_status(&text, 403);
    assert_eq!(record_reads(&r), 2);
    assert_eq!(seen(&r.log).len(), 1, "u2 never reaches upstream");
}

#[tokio::test]
async fn requests_refused_before_the_read_neither_read_nor_fill_the_cache() {
    let env_pin = |c: &mut ProxyConfig| {
        c.cred_pins.insert(HANDLE.into(), "other.test".into());
    };
    let r = rig_cfg(env_pin).await;
    for _ in 0..2 {
        let text = intercepted(&r, SPOOFY_GET).await;
        assert_status(&text, 403);
        assert_has(&text, MISMATCH);
    }
    assert_eq!(record_reads(&r), 0);
    let r = rig_cfg(|c| c.vm.denylist = HostList::parse(UP).unwrap()).await;
    let (_s, head) = connect(r.vm, V2_AGENT).await;
    assert_status(&head, 403);
    assert_eq!(record_reads(&r), 0);
}
