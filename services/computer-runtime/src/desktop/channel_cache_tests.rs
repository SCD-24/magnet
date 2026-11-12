//! Tests of `channel_cache.rs` over a dialer whose channels never connect: what is cached, what
//! a forget and a transport failure drop, and which calls are repeated on a fresh dial.

use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use hyper_util::rt::TokioIo;
use tokio::net::UnixStream;
use tonic::transport::{Endpoint, Uri};

use super::*;
use crate::desktop::{AgentInput, DesktopDriver, DesktopSpec, GrpcDesktopDriver, InputError};
use crate::machine::VmKind;

/// The VM under test.
const VM_ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// Another VM.
const OTHER_VM_ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCE";
/// A cache size small enough to fill.
const SMALL_CAP: usize = 2;
/// A pause that orders two uses of the cache under paused time.
const TICK: Duration = Duration::from_millis(1);

fn vm(id: &str) -> VmSpec {
    VmSpec {
        id: id.to_string(),
        user_id: "user".to_string(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: "base-1".to_string(),
        size: None,
        fresh_root: false,
    }
}

/// A channel whose every connect is refused, so each call on it fails in transport.
fn dead_channel() -> Channel {
    let refuse = tower::service_fn(|_: Uri| async {
        Err::<TokioIo<UnixStream>, _>(io::Error::new(io::ErrorKind::ConnectionRefused, "dead"))
    });
    Endpoint::from_static("http://vm-daemon").connect_with_connector_lazy(refuse)
}

/// A dialer that counts its dials and hands out [`dead_channel`]s.
#[derive(Default)]
struct CountingDialer(AtomicUsize);

impl CountingDialer {
    fn dials(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }
}

#[async_trait::async_trait]
impl DaemonDialer for CountingDialer {
    async fn connect(&self, _vm: &VmSpec) -> Result<Channel, DriverError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(dead_channel())
    }
}

/// A status as tonic makes it from a lost connection: it has a source.
fn lost() -> Status {
    Status::from_error(Box::new(io::Error::new(io::ErrorKind::BrokenPipe, "lost")))
}

/// Runs a call through `cache` that answers `answers` in turn (then `Ok`), and how many ran.
async fn run(
    cache: &ChannelCache,
    dialer: &CountingDialer,
    answers: Vec<Status>,
) -> Result<(), Status> {
    let answers = Mutex::new(answers.into_iter());
    cache
        .idempotent(dialer, &vm(VM_ID), |_| {
            let answer = answers.lock().unwrap().next();
            async move { answer.map_or(Ok(()), Err) }
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn consecutive_calls_to_one_vm_share_one_dial_and_another_vm_gets_its_own() {
    let (cache, dialer) = (ChannelCache::default(), CountingDialer::default());
    run(&cache, &dialer, vec![]).await.unwrap();
    run(&cache, &dialer, vec![]).await.unwrap();
    assert_eq!(dialer.dials(), 1);

    cache.channel(&dialer, &vm(OTHER_VM_ID)).await.unwrap();
    assert_eq!(dialer.dials(), 2);
}

#[tokio::test]
async fn a_forget_drops_the_channel_and_a_dial_begun_before_it_is_not_cached() {
    let (cache, dialer) = (ChannelCache::default(), CountingDialer::default());
    run(&cache, &dialer, vec![]).await.unwrap();
    cache.forget(VM_ID);
    run(&cache, &dialer, vec![]).await.unwrap();
    assert_eq!(dialer.dials(), 2, "the forgotten channel was used again");

    let begun = cache.slots().epoch;
    cache.forget(OTHER_VM_ID);
    cache.put(OTHER_VM_ID, begun, dead_channel());
    assert!(
        cache.get(OTHER_VM_ID).is_none(),
        "a dial from before the forget was cached"
    );
}

#[tokio::test]
async fn a_transport_failure_on_a_cached_channel_is_retried_once_on_a_fresh_dial() {
    let (cache, dialer) = (ChannelCache::default(), CountingDialer::default());
    run(&cache, &dialer, vec![]).await.unwrap();

    run(&cache, &dialer, vec![lost()]).await.unwrap();
    assert_eq!(dialer.dials(), 2);
    let err = run(&cache, &dialer, vec![lost(), lost()])
        .await
        .unwrap_err();
    assert_eq!(err.message(), lost().message());
    assert_eq!(dialer.dials(), 3, "retried more than once");
    assert!(cache.get(VM_ID).is_none(), "a failed channel stayed cached");
}

#[tokio::test]
async fn a_transport_failure_on_a_fresh_dial_evicts_without_a_retry() {
    let (cache, dialer) = (ChannelCache::default(), CountingDialer::default());
    run(&cache, &dialer, vec![lost()]).await.unwrap_err();
    assert_eq!(dialer.dials(), 1);
    assert!(cache.get(VM_ID).is_none());
}

#[tokio::test]
async fn a_daemon_answer_keeps_the_channel_and_is_not_retried() {
    let (cache, dialer) = (ChannelCache::default(), CountingDialer::default());
    let err = run(&cache, &dialer, vec![Status::unavailable("busy")]).await;
    assert_eq!(err.unwrap_err().message(), "busy");
    run(&cache, &dialer, vec![]).await.unwrap();
    assert_eq!(dialer.dials(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_full_cache_drops_the_channel_unused_the_longest_and_an_idle_one_expires() {
    let cache = ChannelCache::new(SMALL_CAP, CHANNEL_IDLE);
    for id in [VM_ID, OTHER_VM_ID] {
        cache.put(id, 0, dead_channel());
        tokio::time::advance(TICK).await;
    }
    assert!(cache.get(VM_ID).is_some());
    tokio::time::advance(TICK).await;
    cache.put("third", 0, dead_channel());
    assert!(
        cache.get(OTHER_VM_ID).is_none(),
        "not the least recently used dropped"
    );
    assert!(cache.get(VM_ID).is_some() && cache.get("third").is_some());

    tokio::time::advance(CHANNEL_IDLE).await;
    assert!(cache.get(VM_ID).is_none(), "an idle channel stayed cached");
}

/// A driver over a [`CountingDialer`] with a dead channel cached for [`VM_ID`].
fn driver_with_cached_dead_channel() -> (GrpcDesktopDriver, Arc<CountingDialer>) {
    let dialer = Arc::new(CountingDialer::default());
    let driver = GrpcDesktopDriver::with_dialer(dialer.clone(), Arc::new(KeyState::new()));
    driver.channels.put(VM_ID, 0, dead_channel());
    (driver, dialer)
}

/// The cached channel is dead: the key push is repeated on one fresh dial, the input itself is
/// sent once and its failure answered as before, and the failed channel is not kept.
#[tokio::test]
async fn an_input_is_never_repeated_on_a_fresh_dial() {
    let (driver, dialer) = driver_with_cached_dead_channel();
    let input = AgentInput {
        agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW".into(),
        display: 3,
        kind: "click".into(),
        args: vec![],
        execution_token: "token".into(),
        tool_ref: "computer@1:click".into(),
        arguments: b"{}".to_vec(),
        destination: "desktop".into(),
        credential_handle: String::new(),
    };

    let err = driver.agent_input(&vm(VM_ID), &input).await.unwrap_err();

    assert!(matches!(err, InputError::Driver(_)), "{err:?}");
    assert_eq!(dialer.dials(), 1, "only the key push may be repeated");
    assert!(driver.channels.get(VM_ID).is_none());
}

/// The same dead channel under `EnsureDesktop`, which is safe to repeat: one more try on one
/// fresh dial, then the error.
#[tokio::test]
async fn an_ensure_on_a_dead_cached_channel_is_repeated_once() {
    let (driver, dialer) = driver_with_cached_dead_channel();
    let desktop = DesktopSpec {
        agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW".into(),
        display: 3,
        shared_enabled: false,
    };

    driver.ensure(&vm(VM_ID), &desktop).await.unwrap_err();

    assert_eq!(dialer.dials(), 1);
    assert!(driver.channels.get(VM_ID).is_none());
}
