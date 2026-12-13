//! Secret windows against fake Guards: placement first, then windows, for the same VM; fail closed;
//! never cached.

use std::sync::{Arc, Mutex};

use tonic::{Code, Status};

use super::placement::{Placement, PlacementBackend, PlacementGate, MAX_CHECKS_PER_VM};
use super::placement_tests::FakePlacement;
use super::windows::{SecretWindows, WindowBackend};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const VM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const DOCS: &str = "user.docs";
/// No handles.
const NONE: [String; 0] = [];

/// The order the Guard was asked in, shared by both fakes.
pub(crate) type Order = Arc<Mutex<Vec<&'static str>>>;

/// Answers `ListOpenSecretWindows` as scripted and records every question.
pub(crate) struct FakeWindows {
    answer: Mutex<Result<Vec<String>, Code>>,
    /// Every call waits forever while set.
    pub(crate) hang: Mutex<bool>,
    pub(crate) asked: Mutex<Vec<(String, String, String)>>,
    order: Order,
}

impl FakeWindows {
    /// A fake that answers `answer` and logs its calls in `order`.
    pub(crate) fn new(answer: Result<Vec<String>, Code>, order: &Order) -> Arc<Self> {
        Arc::new(Self {
            answer: Mutex::new(answer),
            hang: Mutex::new(false),
            asked: Mutex::default(),
            order: order.clone(),
        })
    }

    /// Scripts the next answers.
    pub(crate) fn say(&self, answer: Result<Vec<String>, Code>) {
        *self.answer.lock().unwrap() = answer;
    }

    /// How many times the Guard was asked about windows.
    pub(crate) fn calls(&self) -> usize {
        self.asked.lock().unwrap().len()
    }
}

#[tonic::async_trait]
impl WindowBackend for FakeWindows {
    async fn open_handles(&self, user: &str, agent: &str, vm: &str) -> Result<Vec<String>, Status> {
        self.order.lock().unwrap().push("windows");
        let asked = (user.to_owned(), agent.to_owned(), vm.to_owned());
        self.asked.lock().unwrap().push(asked);
        if *self.hang.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        let answer = self.answer.lock().unwrap().clone();
        answer.map_err(|c| Status::new(c, "fake"))
    }
}

/// [`FakePlacement`] that also logs its calls in the shared order.
pub(crate) struct OrderedPlacement {
    pub(crate) inner: Arc<FakePlacement>,
    order: Order,
}

#[tonic::async_trait]
impl PlacementBackend for OrderedPlacement {
    async fn placement(&self, user: &str, agent: &str, vm: &str) -> Result<Placement, Status> {
        self.order.lock().unwrap().push("placement");
        self.inner.placement(user, agent, vm).await
    }
}

/// The fakes and the windows asking them.
pub(crate) struct Rig {
    pub(crate) placement: Arc<FakePlacement>,
    pub(crate) windows: Arc<FakeWindows>,
    pub(crate) order: Order,
    pub(crate) gate: Arc<PlacementGate>,
    pub(crate) secret_windows: Arc<SecretWindows>,
}

/// Placement answers `placed` (attached secrets withheld, as on the shared VM, root or not); windows
/// answer `open`.
pub(crate) fn rig(placed: Result<bool, Code>, open: Result<Vec<String>, Code>) -> Rig {
    let order = Order::default();
    let placement = FakePlacement::new(placed);
    placement.say_attached(false);
    let ordered = OrderedPlacement {
        inner: placement.clone(),
        order: order.clone(),
    };
    let gate = Arc::new(PlacementGate::new(Arc::new(ordered)));
    let windows = FakeWindows::new(open, &order);
    let secret_windows = Arc::new(SecretWindows::new(windows.clone(), gate.clone()));
    Rig {
        placement,
        windows,
        order,
        gate,
        secret_windows,
    }
}

fn docs() -> Vec<String> {
    vec![DOCS.to_owned()]
}

#[tokio::test(start_paused = true)]
async fn a_placed_agent_gets_its_open_handles_and_placement_is_asked_first_for_the_same_vm() {
    let r = rig(Ok(true), Ok(docs()));
    assert_eq!(r.secret_windows.open_for(USER, AGENT, VM).await, Ok(docs()));
    let want = [(USER.to_owned(), AGENT.to_owned(), VM.to_owned())];
    assert_eq!(*r.placement.asked.lock().unwrap(), want);
    assert_eq!(*r.windows.asked.lock().unwrap(), want, "the same VM id");
    assert_eq!(*r.order.lock().unwrap(), ["placement", "windows"]);
}

#[tokio::test(start_paused = true)]
async fn an_agent_not_placed_has_no_windows_and_windows_are_not_asked() {
    let r = rig(Ok(false), Ok(docs()));
    assert_eq!(
        r.secret_windows.open_for(USER, AGENT, VM).await,
        Ok(NONE.to_vec())
    );
    assert_eq!(r.windows.calls(), 0);
    assert_eq!(*r.order.lock().unwrap(), ["placement"]);
}

#[tokio::test(start_paused = true)]
async fn a_placement_the_guard_cannot_answer_asks_no_windows() {
    for code in [Code::Unavailable, Code::NotFound, Code::Internal] {
        let r = rig(Err(code), Ok(docs()));
        assert_eq!(
            r.secret_windows.open_for(USER, AGENT, VM).await,
            Ok(NONE.to_vec())
        );
        assert_eq!(r.windows.calls(), 0, "{code:?}");
    }
    let r = rig(Ok(true), Ok(docs()));
    *r.placement.hang.lock().unwrap() = true;
    assert_eq!(
        r.secret_windows.open_for(USER, AGENT, VM).await,
        Ok(NONE.to_vec())
    );
    assert_eq!(r.windows.calls(), 0, "placement timed out");
}

#[tokio::test(start_paused = true)]
async fn a_windows_error_or_timeout_is_an_error_never_no_windows() {
    for (code, reason) in [
        (Code::Unavailable, "unavailable"),
        (Code::NotFound, "not_found"),
        (Code::Internal, "grpc_error"),
    ] {
        let r = rig(Ok(true), Err(code));
        let got = r.secret_windows.open_for(USER, AGENT, VM).await;
        assert_eq!(got, Err(reason), "{code:?}");
        assert_eq!(r.windows.calls(), 1, "{code:?}");
    }
    let r = rig(Ok(true), Ok(docs()));
    *r.windows.hang.lock().unwrap() = true;
    let got = r.secret_windows.open_for(USER, AGENT, VM).await;
    assert_eq!(got, Err("timeout"));
}

#[tokio::test(start_paused = true)]
async fn a_vm_past_its_share_of_windows_calls_fails_and_other_vms_are_served() {
    let r = rig(Ok(true), Ok(docs()));
    *r.windows.hang.lock().unwrap() = true;
    let mut held = Vec::new();
    for _ in 0..MAX_CHECKS_PER_VM {
        let sw = r.secret_windows.clone();
        held.push(tokio::spawn(
            async move { sw.open_for(USER, AGENT, VM).await },
        ));
    }
    tokio::task::yield_now().await;
    assert_eq!(
        r.windows.calls(),
        MAX_CHECKS_PER_VM,
        "the share is in flight"
    );
    let over = r.secret_windows.open_for(USER, AGENT, VM).await;
    assert_eq!(over, Err("check_cap"), "one more than the share");
    assert_eq!(
        r.windows.calls(),
        MAX_CHECKS_PER_VM,
        "the Guard was not asked"
    );
    *r.windows.hang.lock().unwrap() = false;
    let other = r
        .secret_windows
        .open_for(USER, AGENT, "01ARZ3NDEKTSV4RRFFQ69G5FAY")
        .await;
    assert_eq!(other, Ok(docs()), "another VM keeps its share");
    for h in held {
        assert_eq!(h.await.unwrap(), Err("timeout"));
    }
    let again = r.secret_windows.open_for(USER, AGENT, VM).await;
    assert_eq!(again, Ok(docs()), "slots are given back");
}

#[tokio::test(start_paused = true)]
async fn every_call_asks_the_guard_again() {
    let r = rig(Ok(true), Ok(docs()));
    assert_eq!(r.secret_windows.open_for(USER, AGENT, VM).await, Ok(docs()));
    r.windows.say(Ok(Vec::new()));
    assert_eq!(
        r.secret_windows.open_for(USER, AGENT, VM).await,
        Ok(NONE.to_vec())
    );
    assert_eq!(r.windows.calls(), 2, "not cached");
    assert_eq!(r.gate.in_flight(), 0);
}
