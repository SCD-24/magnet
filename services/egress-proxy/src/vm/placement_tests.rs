//! Placement gate against a fake Guard: what it confirms, drops and caches.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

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
    /// Every call waits forever while set.
    pub(crate) hang: Mutex<bool>,
    pub(crate) asked: Mutex<Vec<(String, String, String)>>,
    calls: AtomicUsize,
}

impl FakePlacement {
    pub(crate) fn new(answer: Result<bool, Code>) -> Arc<Self> {
        Arc::new(Self {
            answer: Mutex::new(answer),
            attached: Mutex::new(true),
            hang: Mutex::new(false),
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
        let answer = *self.answer.lock().unwrap();
        let attached_secrets = *self.attached.lock().unwrap();
        answer
            .map(|placed| Placement {
                placed,
                attached_secrets,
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
    let gate = fake.gate();
    let want = Placement {
        placed: true,
        attached_secrets: false,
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
