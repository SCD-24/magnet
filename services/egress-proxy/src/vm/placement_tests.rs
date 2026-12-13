//! Placement gate against a fake Guard: what it confirms, drops and caches.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tonic::{Code, Status};

use super::placement::{
    Placement, PlacementBackend, PlacementGate, ATTACHED_TTL, MAX_CHECKS_PER_VM,
};
use super::shadow::{CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES, MAX_CONCURRENT_CHECKS};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const VM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

/// Answers as scripted and records every question.
pub(crate) struct FakePlacement {
    answer: Mutex<Result<bool, Code>>,
    /// What a placed answer says of attached secrets.
    attached: Mutex<bool>,
    /// What a placed answer says of root acting as a sibling on the shared VM.
    shared_root: Mutex<bool>,
    /// Every call waits forever while set.
    pub(crate) hang: Mutex<bool>,
    /// Every call waits this long before it answers (a slow Guard).
    pub(crate) delay: Mutex<Duration>,
    pub(crate) asked: Mutex<Vec<(String, String, String)>>,
    calls: AtomicUsize,
}

impl FakePlacement {
    pub(crate) fn new(answer: Result<bool, Code>) -> Arc<Self> {
        Arc::new(Self {
            answer: Mutex::new(answer),
            attached: Mutex::new(true),
            shared_root: Mutex::new(false),
            hang: Mutex::new(false),
            delay: Mutex::new(Duration::ZERO),
            asked: Mutex::default(),
            calls: AtomicUsize::new(0),
        })
    }

    pub(crate) fn gate(self: &Arc<Self>) -> Arc<PlacementGate> {
        Arc::new(PlacementGate::new(self.clone()))
    }

    pub(crate) fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    pub(crate) fn say(&self, answer: Result<bool, Code>) {
        *self.answer.lock().unwrap() = answer;
    }

    /// Makes placed answers say whether root can act as a sibling on the shared VM.
    pub(crate) fn say_shared_root(&self, root: bool) {
        *self.shared_root.lock().unwrap() = root;
    }

    /// Makes placed answers say whether attached secrets may be injected.
    pub(crate) fn say_attached(&self, attached: bool) {
        *self.attached.lock().unwrap() = attached;
    }
}

#[tonic::async_trait]
impl PlacementBackend for FakePlacement {
    async fn placement(&self, user: &str, agent: &str, vm: &str) -> Result<Placement, Status> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let asked = (user.to_owned(), agent.to_owned(), vm.to_owned());
        self.asked.lock().unwrap().push(asked);
        if *self.hang.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        let delay = *self.delay.lock().unwrap();
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        let answer = *self.answer.lock().unwrap();
        let attached_secrets = *self.attached.lock().unwrap();
        let shared_root = *self.shared_root.lock().unwrap();
        answer
            .map(|placed| Placement {
                placed,
                attached_secrets,
                shared_root,
            })
            .map_err(|c| Status::new(c, "fake"))
    }
}

#[tokio::test(start_paused = true)]
async fn the_guard_is_asked_for_the_user_agent_and_vm_of_the_connection() {
    let fake = FakePlacement::new(Ok(true));
    assert!(fake.gate().is_placed(USER, AGENT, VM).await);
    let asked = fake.asked.lock().unwrap().clone();
    assert_eq!(asked, [(USER.into(), AGENT.into(), VM.into())]);
}

#[tokio::test(start_paused = true)]
async fn an_agent_the_guard_does_not_place_is_not_placed() {
    let fake = FakePlacement::new(Ok(false));
    assert!(!fake.gate().is_placed(USER, AGENT, VM).await);
}

#[tokio::test(start_paused = true)]
async fn every_failure_to_ask_drops_the_claim() {
    for code in [
        Code::Unavailable,
        Code::NotFound,
        Code::PermissionDenied,
        Code::InvalidArgument,
        Code::Internal,
    ] {
        let fake = FakePlacement::new(Err(code));
        assert!(!fake.gate().is_placed(USER, AGENT, VM).await, "{code:?}");
    }
    let fake = FakePlacement::new(Ok(true));
    *fake.hang.lock().unwrap() = true;
    assert!(!fake.gate().is_placed(USER, AGENT, VM).await, "timeout");
}

/// A failure to ask is no answer at all, told apart from a definite "not placed" (#900 fail closed),
/// and says why as the gate logs a Guard failure.
#[tokio::test(start_paused = true)]
async fn a_failure_to_ask_is_no_answer_and_not_placed_is_an_answer() {
    for (code, why) in [
        (Code::Unavailable, "unavailable"),
        (Code::NotFound, "not_found"),
        (Code::PermissionDenied, "permission_denied"),
        (Code::InvalidArgument, "invalid_argument"),
        (Code::Internal, "grpc_error"),
    ] {
        let fake = FakePlacement::new(Err(code));
        assert_eq!(
            fake.gate().check(USER, AGENT, VM).await,
            Err(why),
            "{code:?}"
        );
    }
    let fake = FakePlacement::new(Ok(true));
    *fake.hang.lock().unwrap() = true;
    assert_eq!(fake.gate().check(USER, AGENT, VM).await, Err("timeout"));
    let gate = fake.gate();
    let held = hang_checks(&gate, VM, MAX_CHECKS_PER_VM, "h");
    tokio::task::yield_now().await;
    assert_eq!(gate.check(USER, AGENT, VM).await, Err("vm_check_cap"));
    for h in held {
        let _ = h.await;
    }
    let fake = FakePlacement::new(Ok(false));
    let not_placed = fake.gate().check(USER, AGENT, VM).await;
    assert_eq!(not_placed, Ok(Placement::default()));
}

#[tokio::test(start_paused = true)]
async fn an_error_is_never_kept_and_the_next_connection_asks_again() {
    let fake = FakePlacement::new(Err(Code::Unavailable));
    let gate = fake.gate();
    assert!(!gate.is_placed(USER, AGENT, VM).await);
    fake.say(Ok(true));
    assert!(gate.is_placed(USER, AGENT, VM).await);
    assert_eq!(fake.calls(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_definite_answer_is_kept_for_the_ttl_then_asked_again() {
    let fake = FakePlacement::new(Ok(true));
    let gate = fake.gate();
    assert!(gate.is_placed(USER, AGENT, VM).await);
    assert!(gate.is_placed(USER, AGENT, VM).await);
    assert_eq!(fake.calls(), 1);
    fake.say(Ok(false));
    tokio::time::sleep(CACHE_TTL + CHECK_TIMEOUT).await;
    assert!(!gate.is_placed(USER, AGENT, VM).await, "moved off the VM");
    assert!(!gate.is_placed(USER, AGENT, VM).await);
    assert_eq!(fake.calls(), 2);
}

#[tokio::test(start_paused = true)]
async fn the_answer_is_kept_per_vm_and_per_agent() {
    let fake = FakePlacement::new(Ok(true));
    let gate = fake.gate();
    assert!(gate.is_placed(USER, AGENT, VM).await);
    fake.say(Ok(false));
    assert!(
        !gate
            .is_placed(USER, AGENT, "01ARZ3NDEKTSV4RRFFQ69G5FAY")
            .await
    );
    assert!(!gate.is_placed(USER, "01ARZ3NDEKTSV4RRFFQ69G5FAZ", VM).await);
    assert!(gate.is_placed(USER, AGENT, VM).await, "still kept");
}

#[tokio::test(start_paused = true)]
async fn the_cache_is_bounded() {
    let fake = FakePlacement::new(Ok(true));
    let gate = fake.gate();
    for i in 0..=MAX_CACHE_ENTRIES + 5 {
        assert!(gate.is_placed(USER, &format!("agent{i}"), VM).await);
    }
    // Entries past the bound are asked again, never wrongly answered.
    let before = fake.calls();
    assert!(
        gate.is_placed(USER, &format!("agent{}", MAX_CACHE_ENTRIES + 5), VM)
            .await
    );
    assert_eq!(fake.calls(), before + 1);
}

const _: () = assert!(MAX_CHECKS_PER_VM < MAX_CONCURRENT_CHECKS);

/// Starts `n` checks for `vm` that stay in flight (the fake never answers).
fn hang_checks(
    gate: &Arc<PlacementGate>,
    vm: &'static str,
    n: usize,
    tag: &str,
) -> Vec<tokio::task::JoinHandle<bool>> {
    (0..n)
        .map(|i| {
            let gate = gate.clone();
            let agent = format!("{tag}{i}");
            tokio::spawn(async move { gate.is_placed(USER, &agent, vm).await })
        })
        .collect()
}

#[tokio::test(start_paused = true)]
async fn one_vm_cannot_take_the_shared_checks_of_the_others() {
    const OTHER_VM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
    let fake = FakePlacement::new(Ok(true));
    *fake.hang.lock().unwrap() = true;
    let gate = fake.gate();
    // A hostile guest opens far more checks than its share, all naming unknown agents.
    let hostile = hang_checks(&gate, VM, MAX_CONCURRENT_CHECKS + 10, "x");
    tokio::task::yield_now().await;
    assert_eq!(
        fake.calls(),
        MAX_CHECKS_PER_VM,
        "only its share reaches the Guard"
    );
    // Another VM's first connection is still asked and, once the Guard answers, confirmed.
    *fake.hang.lock().unwrap() = false;
    assert!(gate.is_placed(USER, AGENT, OTHER_VM).await);
    for h in hostile {
        let _ = h.await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_vm_past_its_share_loses_the_claim_and_gets_slots_back_when_checks_end() {
    let fake = FakePlacement::new(Ok(true));
    *fake.hang.lock().unwrap() = true;
    let gate = fake.gate();
    let held = hang_checks(&gate, VM, MAX_CHECKS_PER_VM, "h");
    tokio::task::yield_now().await;
    assert!(
        !gate.is_placed(USER, AGENT, VM).await,
        "share used: claim dropped"
    );
    // The held checks time out and give their slots back; the next one is asked again.
    for h in held {
        assert!(!h.await.unwrap(), "timed out: dropped");
    }
    *fake.hang.lock().unwrap() = false;
    assert!(gate.is_placed(USER, AGENT, VM).await);
}

#[tokio::test(start_paused = true)]
async fn the_guard_answer_on_attached_secrets_is_kept_with_the_placement() {
    let fake = FakePlacement::new(Ok(true));
    fake.say_attached(false);
    fake.say_shared_root(true);
    let gate = fake.gate();
    let want = Placement {
        placed: true,
        attached_secrets: false,
        shared_root: true,
    };
    assert_eq!(gate.placement(USER, AGENT, VM).await, want);
    assert_eq!(
        gate.placement(USER, AGENT, VM).await,
        want,
        "from the cache"
    );
    assert_eq!(fake.calls(), 1);
    fake.say_attached(true);
    let other = gate
        .placement(USER, AGENT, "01ARZ3NDEKTSV4RRFFQ69G5FAY")
        .await;
    assert!(other.placed && other.attached_secrets);
}

#[tokio::test(start_paused = true)]
async fn not_placed_never_carries_attached_secrets() {
    let fake = FakePlacement::new(Ok(false));
    let got = fake.gate().placement(USER, AGENT, VM).await;
    assert_eq!(got, Placement::default());
    let failed = FakePlacement::new(Err(Code::Unavailable));
    assert_eq!(
        failed.gate().placement(USER, AGENT, VM).await,
        Placement::default()
    );
}

#[tokio::test(start_paused = true)]
async fn an_answer_that_allows_attached_secrets_is_reused_only_briefly() {
    let fake = FakePlacement::new(Ok(true));
    let gate = fake.gate();
    assert!(gate.placement(USER, AGENT, VM).await.attached_secrets);
    assert!(gate.placement(USER, AGENT, VM).await.attached_secrets);
    assert_eq!(fake.calls(), 1, "within the short TTL");
    fake.say_attached(false);
    tokio::time::sleep(ATTACHED_TTL + std::time::Duration::from_millis(1)).await;
    assert!(
        !gate.placement(USER, AGENT, VM).await.attached_secrets,
        "root turned on: seen within the short TTL, not the 30 s one"
    );
    assert_eq!(fake.calls(), 2);
}

#[tokio::test(start_paused = true)]
async fn an_answer_that_takes_rights_away_keeps_the_long_ttl() {
    let fake = FakePlacement::new(Ok(true));
    fake.say_attached(false);
    let gate = fake.gate();
    assert!(!gate.placement(USER, AGENT, VM).await.attached_secrets);
    tokio::time::sleep(ATTACHED_TTL * 2).await;
    assert!(!gate.placement(USER, AGENT, VM).await.attached_secrets);
    assert_eq!(fake.calls(), 1);
    tokio::time::sleep(CACHE_TTL).await;
    gate.placement(USER, AGENT, VM).await;
    assert_eq!(fake.calls(), 2);
}

/// How many connections a package manager may open at once for one agent.
const BURST: usize = 16;
const _: () = assert!(BURST > MAX_CHECKS_PER_VM);

/// A Guard slower than the burst but within `CHECK_TIMEOUT`.
const SLOW: Duration = Duration::from_secs(1);
const _: () = assert!(SLOW.as_nanos() < CHECK_TIMEOUT.as_nanos());

/// Starts `n` checks for one key at once.
fn burst(
    gate: &Arc<PlacementGate>,
    agent: &'static str,
    n: usize,
) -> Vec<tokio::task::JoinHandle<Result<Placement, &'static str>>> {
    (0..n)
        .map(|_| {
            let gate = gate.clone();
            tokio::spawn(async move { gate.check(USER, agent, VM).await })
        })
        .collect()
}

/// Lets every spawned task run up to its wait (time is paused: it moves only when all are idle).
async fn settle() {
    tokio::time::sleep(Duration::from_millis(1)).await;
}

#[tokio::test(start_paused = true)]
async fn a_burst_for_one_agent_shares_one_check_and_all_get_its_answer() {
    let fake = FakePlacement::new(Ok(true));
    *fake.delay.lock().unwrap() = SLOW;
    let gate = fake.gate();
    let held = burst(&gate, AGENT, BURST);
    settle().await;
    assert_eq!(fake.calls(), 1, "one Guard question for the burst");
    for h in held {
        assert!(h.await.unwrap().unwrap().placed, "every connection placed");
    }
    assert_eq!(gate.in_flight(), 0);
    assert!(gate.is_placed(USER, AGENT, VM).await, "kept");
    assert_eq!(fake.calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_burst_that_gets_no_answer_shares_it_keeps_nothing_and_the_next_asks_again() {
    let fake = FakePlacement::new(Err(Code::Unavailable));
    *fake.delay.lock().unwrap() = SLOW;
    let gate = fake.gate();
    let held = burst(&gate, AGENT, BURST);
    for h in held {
        assert_eq!(h.await.unwrap(), Err("unavailable"), "fail closed");
    }
    assert_eq!(fake.calls(), 1, "no stampede of fresh checks");
    assert_eq!(gate.in_flight(), 0);
    fake.say(Ok(true));
    assert!(
        gate.is_placed(USER, AGENT, VM).await,
        "not cached: asked again"
    );
    assert_eq!(fake.calls(), 2);
}

/// Waiting on a key's check takes none of the VM's share; distinct keys still take one each.
#[tokio::test(start_paused = true)]
async fn waiters_take_no_slot_and_distinct_agents_are_still_capped_per_vm() {
    let fake = FakePlacement::new(Ok(true));
    *fake.hang.lock().unwrap() = true;
    let gate = fake.gate();
    let same = burst(&gate, AGENT, BURST);
    settle().await;
    assert_eq!(fake.calls(), 1, "the burst holds one slot");
    let distinct = hang_checks(&gate, VM, MAX_CHECKS_PER_VM - 1, "d");
    settle().await;
    assert_eq!(
        fake.calls(),
        MAX_CHECKS_PER_VM,
        "the rest of the share is free"
    );
    assert_eq!(gate.check(USER, "other", VM).await, Err("vm_check_cap"));
    assert_eq!(fake.calls(), MAX_CHECKS_PER_VM);
    for h in same {
        assert_eq!(h.await.unwrap(), Err("timeout"));
    }
    for h in distinct {
        assert!(!h.await.unwrap());
    }
    assert_eq!(gate.in_flight(), 0);
}

#[tokio::test(start_paused = true)]
async fn the_check_outlives_the_connection_that_started_it() {
    let fake = FakePlacement::new(Ok(true));
    *fake.delay.lock().unwrap() = SLOW;
    let gate = fake.gate();
    let leader = burst(&gate, AGENT, 1).remove(0);
    settle().await;
    let followers = burst(&gate, AGENT, BURST - 1);
    settle().await;
    leader.abort();
    assert!(leader.await.unwrap_err().is_cancelled());
    for h in followers {
        assert!(h.await.unwrap().unwrap().placed);
    }
    assert_eq!(fake.calls(), 1);
    assert_eq!(gate.in_flight(), 0);

    // Every waiter gone: the check still ends, is kept and leaves the map.
    fake.say_attached(false);
    tokio::time::sleep(CACHE_TTL).await;
    let all = burst(&gate, AGENT, BURST);
    settle().await;
    for h in &all {
        h.abort();
    }
    tokio::time::sleep(SLOW).await;
    assert_eq!(gate.in_flight(), 0);
    assert_eq!(fake.calls(), 2);
    let kept = gate.placement(USER, AGENT, VM).await;
    assert!(kept.placed && !kept.attached_secrets);
    assert_eq!(fake.calls(), 2, "the abandoned check's answer was kept");
}

/// On a runtime that has shut down, `spawn` drops the check on the calling thread; the gate
/// must not be holding its in-flight lock then, or that thread deadlocks and shutdown hangs.
#[test]
fn a_check_started_after_the_runtime_shut_down_fails_closed_and_returns() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let handle = rt.handle().clone();
    let gate = FakePlacement::new(Ok(true)).gate();
    // Blocks until the runtime has closed its task list, so the spawn below is dropped at once.
    rt.shutdown_timeout(Duration::from_secs(5));
    let (done, outcome) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _entered = handle.enter();
        let mut check = std::pin::pin!(gate.check(USER, AGENT, VM));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let polled = std::future::Future::poll(check.as_mut(), &mut cx);
        let _ = done.send(match polled {
            std::task::Poll::Ready(result) => Some(result.is_ok()),
            std::task::Poll::Pending => None,
        });
    });
    let placed = outcome
        .recv_timeout(Duration::from_secs(3))
        .expect("the check returned instead of deadlocking");
    assert_eq!(
        placed,
        Some(false),
        "a check that never ran fails closed at once"
    );
}
