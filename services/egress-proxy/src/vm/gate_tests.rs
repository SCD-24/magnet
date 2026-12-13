//! Enforcing gate against a fake Guard: what it refuses, raises, caches and cuts.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use guard_proto::guard::v1::{EgressAllowReason, EgressApprovalResult, EgressDecision};
use tokio::time::{sleep, Instant};
use tonic::{Code, Status};

use super::gate::{enforce, EnforceGate, GateBackend, GuardAnswer, Who};
use super::policy::HostList;
use super::shadow::{EgressCheck, CACHE_TTL, CHECK_TIMEOUT, MAX_CONCURRENT_CHECKS};
use super::{GateMode, VmConfig, VM_SYSTEM_ALLOWLIST_ENV};
use crate::decision::{
    ReasonCode, APPROVAL_DENIED, APPROVAL_REQUIRED, DESTINATION_NOT_ALLOWED, DESTINATION_PRIVATE,
    GATE_UNAVAILABLE, NO_ACTIVE_RUN, NO_AGENT_IDENTITY, UNATTENDED_DESTINATION_NOT_ALLOWED,
};

pub(crate) const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
pub(crate) const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
pub(super) const HOST: &str = "new.example";
const WHO: Who<'static> = Who {
    user: Some(USER),
    agent: Some(AGENT),
    system: false,
    attached_secrets: true,
    shared_root: false,
    placement_failure: None,
};

pub(crate) const ALLOW: GuardAnswer = (EgressDecision::Allow, EgressAllowReason::Unspecified);
pub(crate) const USER_CONTROL: GuardAnswer =
    (EgressDecision::Allow, EgressAllowReason::UserControl);
pub(crate) const ASK: GuardAnswer = (
    EgressDecision::ApprovalRequired,
    EgressAllowReason::Unspecified,
);
pub(super) const UNSPECIFIED: GuardAnswer =
    (EgressDecision::Unspecified, EgressAllowReason::Unspecified);

#[derive(Clone, Copy)]
pub(crate) enum Reply<T> {
    Say(T),
    Fail(Code),
    Hang,
}

/// Answers as scripted; raises at most one card, as the Guard does per agent, run and host.
pub(crate) struct FakeGuard {
    check: Mutex<Reply<GuardAnswer>>,
    raise: Mutex<Reply<EgressApprovalResult>>,
    delay: Mutex<Duration>,
    last_host: Mutex<String>,
    pub(super) shadow_checks: AtomicUsize,
    pub(crate) checks: AtomicUsize,
    pub(crate) raises: AtomicUsize,
    pub(crate) cards: AtomicUsize,
}

impl FakeGuard {
    pub(crate) fn new(check: Reply<GuardAnswer>) -> Arc<Self> {
        Arc::new(Self {
            check: Mutex::new(check),
            raise: Mutex::new(Reply::Say(EgressApprovalResult::Raised)),
            delay: Mutex::new(Duration::ZERO),
            last_host: Mutex::new(String::new()),
            shadow_checks: AtomicUsize::new(0),
            checks: AtomicUsize::new(0),
            raises: AtomicUsize::new(0),
            cards: AtomicUsize::new(0),
        })
    }

    pub(crate) fn answer(&self, check: Reply<GuardAnswer>) {
        *self.check.lock().unwrap() = check;
    }

    pub(crate) fn raising(&self, raise: Reply<EgressApprovalResult>) {
        *self.raise.lock().unwrap() = raise;
    }

    pub(super) fn delaying(&self, delay: Duration) {
        *self.delay.lock().unwrap() = delay;
    }

    /// The host of the latest shadow-mode check.
    pub(super) fn last_host(&self) -> String {
        self.last_host.lock().unwrap().clone()
    }

    pub(crate) fn count(counter: &AtomicUsize) -> usize {
        counter.load(Ordering::SeqCst)
    }

    pub(crate) fn gate(self: &Arc<Self>) -> Arc<EnforceGate> {
        Arc::new(EnforceGate::new(self.clone()))
    }
}

#[allow(clippy::result_large_err)] // `Status` is what the trait it serves returns.
async fn reply<T: Copy>(reply: Reply<T>) -> Result<T, Status> {
    match reply {
        Reply::Say(v) => Ok(v),
        Reply::Fail(c) => Err(Status::new(c, "fake")),
        Reply::Hang => std::future::pending().await,
    }
}

#[tonic::async_trait]
impl GateBackend for FakeGuard {
    async fn check(&self, _: &str, _: &str, _: &str, _: u16) -> Result<GuardAnswer, Status> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        let delay = *self.delay.lock().unwrap();
        sleep(delay).await;
        let scripted = *self.check.lock().unwrap();
        reply(scripted).await
    }

    async fn raise(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: u16,
    ) -> Result<EgressApprovalResult, Status> {
        self.raises.fetch_add(1, Ordering::SeqCst);
        let scripted = *self.raise.lock().unwrap();
        let answer = reply(scripted).await?;
        if answer != EgressApprovalResult::Raised {
            return Ok(answer);
        }
        let first = self
            .cards
            .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst);
        Ok(first.map_or(EgressApprovalResult::AlreadyPending, |_| answer))
    }
}

/// So a shadow-mode test can run the real checker against the same script.
#[tonic::async_trait]
impl EgressCheck for FakeGuard {
    async fn check(&self, _: &str, _: &str, host: &str) -> Result<EgressDecision, Status> {
        self.shadow_checks.fetch_add(1, Ordering::SeqCst);
        *self.last_host.lock().unwrap() = host.to_owned();
        let scripted = *self.check.lock().unwrap();
        reply(scripted).await.map(|(decision, _)| decision)
    }
}

fn enforcing(gate: &Arc<EnforceGate>) -> VmConfig {
    let mut cfg = VmConfig::from_vars(|_| None).unwrap();
    cfg.gate_mode = GateMode::Enforce;
    cfg.gate = Some(gate.clone());
    cfg
}

async fn admit(gate: &Arc<EnforceGate>) -> Result<(), ReasonCode> {
    gate.admit(USER, AGENT, HOST).await.map(|_| ())
}

#[tokio::test(start_paused = true)]
async fn repeated_attempts_are_each_refused_with_one_card() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let gate = guard.gate();
    for _ in 0..3 {
        assert_eq!(admit(&gate).await, Err(APPROVAL_REQUIRED));
    }
    assert_eq!(FakeGuard::count(&guard.cards), 1);
}

#[tokio::test(start_paused = true)]
async fn retry_passes_right_after_approval() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let gate = guard.gate();
    assert_eq!(admit(&gate).await, Err(APPROVAL_REQUIRED));
    guard.answer(Reply::Say(ALLOW));
    assert_eq!(admit(&gate).await, Ok(()));
}

#[tokio::test(start_paused = true)]
async fn no_run_refuses_without_a_card() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    guard.raising(Reply::Say(EgressApprovalResult::NoRun));
    assert_eq!(admit(&guard.gate()).await, Err(NO_ACTIVE_RUN));
    assert_eq!(FakeGuard::count(&guard.cards), 0);
}

#[tokio::test(start_paused = true)]
async fn a_final_answer_refuses_without_a_card_and_a_later_allow_still_passes() {
    for (result, reason) in [
        (EgressApprovalResult::Denied, APPROVAL_DENIED),
        (
            EgressApprovalResult::Unattended,
            UNATTENDED_DESTINATION_NOT_ALLOWED,
        ),
    ] {
        let guard = FakeGuard::new(Reply::Say(ASK));
        guard.raising(Reply::Say(result));
        let gate = guard.gate();
        assert_eq!(admit(&gate).await, Err(reason));
        assert_eq!(FakeGuard::count(&guard.cards), 0);
        guard.answer(Reply::Say(ALLOW));
        assert_eq!(admit(&gate).await, Ok(()));
    }
}

#[tokio::test(start_paused = true)]
async fn raise_answering_allowed_admits() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    guard.raising(Reply::Say(EgressApprovalResult::Allowed));
    assert_eq!(admit(&guard.gate()).await, Ok(()));
}

#[tokio::test(start_paused = true)]
async fn failed_checks_refuse_as_gate_unavailable_within_the_bound() {
    for check in [
        Reply::Fail(Code::Unavailable),
        Reply::Fail(Code::NotFound),
        Reply::Say(UNSPECIFIED),
        Reply::Hang,
    ] {
        let guard = FakeGuard::new(check);
        let started = Instant::now();
        assert_eq!(admit(&guard.gate()).await, Err(GATE_UNAVAILABLE));
        assert!(started.elapsed() <= CHECK_TIMEOUT);
        assert_eq!(FakeGuard::count(&guard.raises), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn failed_raises_refuse_as_gate_unavailable_within_the_bound() {
    for raise in [
        Reply::Say(EgressApprovalResult::NotEnforcing),
        Reply::Say(EgressApprovalResult::Unspecified),
        Reply::Fail(Code::Unavailable),
        Reply::Hang,
    ] {
        let guard = FakeGuard::new(Reply::Say(ASK));
        guard.raising(raise);
        let started = Instant::now();
        assert_eq!(admit(&guard.gate()).await, Err(GATE_UNAVAILABLE));
        assert!(started.elapsed() <= CHECK_TIMEOUT);
    }
}

#[tokio::test(start_paused = true)]
async fn checks_and_raises_share_the_cap_and_a_full_cap_refuses() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    guard.raising(Reply::Hang);
    let gate = guard.gate();
    let held: Vec<_> = (0..MAX_CONCURRENT_CHECKS)
        .map(|_| {
            let gate = gate.clone();
            tokio::spawn(async move { admit(&gate).await })
        })
        .collect();
    tokio::task::yield_now().await;
    assert_eq!(FakeGuard::count(&guard.raises), MAX_CONCURRENT_CHECKS);
    assert_eq!(admit(&gate).await, Err(GATE_UNAVAILABLE));
    assert_eq!(FakeGuard::count(&guard.checks), MAX_CONCURRENT_CHECKS);
    for task in held {
        assert_eq!(task.await.unwrap(), Err(GATE_UNAVAILABLE));
    }
}

#[tokio::test(start_paused = true)]
async fn normal_allow_is_cached_until_the_ttl() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    admit(&gate).await.unwrap();
    admit(&gate).await.unwrap();
    assert_eq!(FakeGuard::count(&guard.checks), 1);
    sleep(CACHE_TTL).await;
    admit(&gate).await.unwrap();
    assert_eq!(FakeGuard::count(&guard.checks), 2);
}

#[tokio::test(start_paused = true)]
async fn user_control_allow_is_not_cached_so_a_hand_back_takes_hold() {
    let guard = FakeGuard::new(Reply::Say(USER_CONTROL));
    let gate = guard.gate();
    admit(&gate).await.unwrap();
    guard.answer(Reply::Say(ASK));
    assert_eq!(admit(&gate).await, Err(APPROVAL_REQUIRED));
}

#[tokio::test(start_paused = true)]
async fn missing_identity_is_refused_without_asking() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let cfg = enforcing(&guard.gate());
    for who in [Who { user: None, ..WHO }, Who { agent: None, ..WHO }] {
        let refused = enforce(&cfg, who, HOST).await.map(|_| ());
        assert_eq!(refused, Err(NO_AGENT_IDENTITY));
    }
    assert_eq!(FakeGuard::count(&guard.checks), 0);
}

#[tokio::test(start_paused = true)]
async fn system_marker_reaches_only_allowlisted_hosts_and_no_identity_gets_no_pass() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let mut cfg = enforcing(&guard.gate());
    let system = Who {
        user: None,
        agent: None,
        system: true,
        attached_secrets: true,
        shared_root: false,
        placement_failure: None,
    };
    assert_eq!(
        enforce(&cfg, system, "deb.debian.org").await.map(|_| ()),
        Err(DESTINATION_NOT_ALLOWED),
        "an empty list passes nothing"
    );
    cfg.system_allowlist = HostList::parse("deb.debian.org").unwrap();
    assert!(enforce(&cfg, system, "deb.debian.org")
        .await
        .unwrap()
        .is_none());
    let other = enforce(&cfg, system, HOST).await.map(|_| ());
    assert_eq!(other, Err(DESTINATION_NOT_ALLOWED));
    let agent = enforce(&cfg, Who { agent: None, ..WHO }, "deb.debian.org").await;
    assert_eq!(agent.map(|_| ()), Err(NO_AGENT_IDENTITY));
    assert_eq!(FakeGuard::count(&guard.checks), 0);
}

#[tokio::test(start_paused = true)]
async fn enforce_without_a_gate_refuses() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let mut cfg = enforcing(&guard.gate());
    cfg.gate = None;
    let refused = enforce(&cfg, WHO, HOST).await.map(|_| ());
    assert_eq!(refused, Err(GATE_UNAVAILABLE));
}

#[tokio::test(start_paused = true)]
async fn private_destination_raises_no_card() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let cfg = enforcing(&guard.gate());
    for host in ["10.0.0.1", "localhost", "a.localhost"] {
        let refused = enforce(&cfg, WHO, host).await.map(|_| ());
        assert_eq!(refused, Err(DESTINATION_PRIVATE), "{host}");
    }
    assert_eq!(FakeGuard::count(&guard.checks), 0);
}

#[tokio::test(start_paused = true)]
async fn off_and_shadow_never_ask_never_refuse_never_watch() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    for mode in [GateMode::Off, GateMode::Shadow] {
        let mut cfg = enforcing(&guard.gate());
        cfg.gate_mode = mode;
        let system = Who {
            system: true,
            ..WHO
        };
        let none = Who {
            user: None,
            agent: None,
            system: false,
            attached_secrets: true,
            shared_root: false,
            placement_failure: None,
        };
        for who in [WHO, system, none] {
            assert!(enforce(&cfg, who, HOST).await.unwrap().is_none());
        }
    }
    assert_eq!(FakeGuard::count(&guard.checks), 0);
}

#[test]
fn system_allowlist_is_empty_by_default_and_parsed_as_a_host_list() {
    let cfg = VmConfig::from_vars(|_| None).unwrap();
    assert!(cfg.system_allowlist.is_empty());
    let with = |v: &'static str| {
        VmConfig::from_vars(move |k| (k == VM_SYSTEM_ALLOWLIST_ENV).then(|| v.to_owned()))
    };
    assert!(with("deb.debian.org")
        .unwrap()
        .system_allowlist
        .matches("deb.debian.org"));
    assert!(with("bad host").is_err());
}
