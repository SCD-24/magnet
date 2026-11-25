//! Placement gate against a fake Guard: what it confirms, drops and caches.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tonic::{Code, Status};

use super::placement::{PlacementBackend, PlacementGate};
use super::shadow::{CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const VM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

/// Answers as scripted and records every question.
pub(crate) struct FakePlacement {
    answer: Mutex<Result<bool, Code>>,
    /// Every call waits forever while set.
    hang: Mutex<bool>,
    pub(crate) asked: Mutex<Vec<(String, String, String)>>,
    calls: AtomicUsize,
}

impl FakePlacement {
    pub(crate) fn new(answer: Result<bool, Code>) -> Arc<Self> {
        Arc::new(Self {
            answer: Mutex::new(answer),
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
}

#[tonic::async_trait]
impl PlacementBackend for FakePlacement {
    async fn placed(&self, user: &str, agent: &str, vm: &str) -> Result<bool, Status> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let asked = (user.to_owned(), agent.to_owned(), vm.to_owned());
        self.asked.lock().unwrap().push(asked);
        if *self.hang.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        let answer = *self.answer.lock().unwrap();
        answer.map_err(|c| Status::new(c, "fake"))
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
