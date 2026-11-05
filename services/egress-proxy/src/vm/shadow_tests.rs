//! Shadow gate: what the checker asks the Guard, what it logs, and that it never waits.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use guard_proto::guard::v1::EgressDecision;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use tokio::time::Instant;
use tonic::{Code, Status};

use super::shadow::{
    observe_request, EgressCheck, ShadowChecker, CACHE_TTL, CHECK_TIMEOUT, MAX_CACHE_ENTRIES,
    MAX_CONCURRENT_CHECKS,
};
use super::{GateMode, VmConfig, VM_GATE_ALLOW_OFF_ENV, VM_GATE_MODE_ENV};
use crate::decision::{GateEvent, GateOutcome};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

#[derive(Clone, Copy)]
enum Answer {
    Say(EgressDecision),
    Fail(Code),
    Hang,
}

struct Stub {
    answer: Answer,
    calls: AtomicUsize,
    last_host: std::sync::Mutex<String>,
}

#[tonic::async_trait]
impl EgressCheck for Stub {
    async fn check(&self, _: &str, _: &str, host: &str) -> Result<EgressDecision, Status> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        *self.last_host.lock().unwrap() = host.to_owned();
        match self.answer {
            Answer::Say(d) => Ok(d),
            Answer::Fail(c) => Err(Status::new(c, "stub")),
            Answer::Hang => std::future::pending().await,
        }
    }
}

struct Rig {
    stub: Arc<Stub>,
    checker: Arc<ShadowChecker>,
    events: UnboundedReceiver<GateEvent>,
}

fn rig(answer: Answer) -> Rig {
    let stub = Arc::new(Stub {
        answer,
        calls: AtomicUsize::new(0),
        last_host: std::sync::Mutex::new(String::new()),
    });
    let (tx, events) = unbounded_channel();
    let sink = Arc::new(move |e: &GateEvent| {
        let _ = tx.send(e.clone());
    });
    let checker = Arc::new(ShadowChecker::with_sink(stub.clone(), sink));
    Rig {
        stub,
        checker,
        events,
    }
}

fn calls(r: &Rig) -> usize {
    r.stub.calls.load(Ordering::SeqCst)
}

fn config(mode: GateMode, r: &Rig) -> VmConfig {
    let mut cfg = VmConfig::from_vars(|_| None).unwrap();
    cfg.gate_mode = mode;
    cfg.shadow = Some(r.checker.clone());
    cfg
}

fn observe(cfg: &VmConfig, user: Option<&str>, agent: Option<&str>, system: bool, host: &str) {
    observe_request(cfg, user, agent, system, host);
}

#[tokio::test(start_paused = true)]
async fn off_and_enforce_make_no_call_and_log_nothing() {
    for mode in [GateMode::Off, GateMode::Enforce] {
        let mut r = rig(Answer::Say(EgressDecision::Allow));
        let cfg = config(mode, &r);
        observe(&cfg, Some(USER), Some(AGENT), false, "a.example");
        tokio::time::advance(CHECK_TIMEOUT).await;
        assert_eq!(calls(&r), 0);
        assert!(r.events.try_recv().is_err());
    }
}

#[tokio::test(start_paused = true)]
async fn shadow_logs_the_guards_answer() {
    for (decision, outcome) in [
        (EgressDecision::Allow, GateOutcome::WouldAllow),
        (EgressDecision::ApprovalRequired, GateOutcome::WouldAsk),
    ] {
        let mut r = rig(Answer::Say(decision));
        let cfg = config(GateMode::Shadow, &r);
        observe(&cfg, Some(USER), Some(AGENT), false, "API.Example.com.");
        let e = r.events.recv().await.unwrap();
        assert_eq!((e.outcome, e.agent_id.as_str()), (outcome, AGENT));
        assert_eq!(e.host, "api.example.com");
        assert_eq!(*r.stub.last_host.lock().unwrap(), "api.example.com");
    }
}

#[tokio::test(start_paused = true)]
async fn hanging_guard_never_delays_the_caller_and_times_out() {
    let mut r = rig(Answer::Hang);
    let cfg = config(GateMode::Shadow, &r);
    let start = Instant::now();
    observe(&cfg, Some(USER), Some(AGENT), false, "a.example");
    assert_eq!(start.elapsed(), Duration::ZERO);
    let e = r.events.recv().await.unwrap();
    assert_eq!((e.outcome, e.reason), (GateOutcome::CheckFailed, "timeout"));
    assert_eq!(start.elapsed(), CHECK_TIMEOUT);
}

#[tokio::test(start_paused = true)]
async fn guard_errors_log_check_failed_with_the_code() {
    let cases = [
        (Code::InvalidArgument, "invalid_argument"),
        (Code::NotFound, "not_found"),
        (Code::Unavailable, "unavailable"),
    ];
    for (code, reason) in cases {
        let mut r = rig(Answer::Fail(code));
        let cfg = config(GateMode::Shadow, &r);
        observe(&cfg, Some(USER), Some(AGENT), false, "1.2.3.4");
        let e = r.events.recv().await.unwrap();
        assert_eq!((e.outcome, e.reason), (GateOutcome::CheckFailed, reason));
    }
}

#[tokio::test(start_paused = true)]
async fn cache_hit_makes_no_second_call_until_ttl_passes() {
    let mut r = rig(Answer::Say(EgressDecision::Allow));
    let cfg = config(GateMode::Shadow, &r);
    for _ in 0..2 {
        observe(&cfg, Some(USER), Some(AGENT), false, "a.example");
        r.events.recv().await.unwrap();
    }
    assert_eq!(calls(&r), 1);
    tokio::time::advance(CACHE_TTL + Duration::from_millis(1)).await;
    observe(&cfg, Some(USER), Some(AGENT), false, "a.example");
    r.events.recv().await.unwrap();
    assert_eq!(calls(&r), 2);
}

#[tokio::test(start_paused = true)]
async fn failures_are_not_cached() {
    let mut r = rig(Answer::Fail(Code::Unavailable));
    let cfg = config(GateMode::Shadow, &r);
    for _ in 0..2 {
        observe(&cfg, Some(USER), Some(AGENT), false, "a.example");
        r.events.recv().await.unwrap();
    }
    assert_eq!(calls(&r), 2);
}

#[tokio::test(start_paused = true)]
async fn cache_never_exceeds_its_cap() {
    let mut r = rig(Answer::Say(EgressDecision::Allow));
    let cfg = config(GateMode::Shadow, &r);
    for i in 0..MAX_CACHE_ENTRIES + 5 {
        observe(
            &cfg,
            Some(USER),
            Some(AGENT),
            false,
            &format!("h{i}.example"),
        );
        r.events.recv().await.unwrap();
    }
    assert_eq!(r.checker.cache_len(), MAX_CACHE_ENTRIES);
}

#[tokio::test(start_paused = true)]
async fn concurrent_checks_are_capped() {
    let mut r = rig(Answer::Hang);
    let cfg = config(GateMode::Shadow, &r);
    let extra = 3;
    for i in 0..MAX_CONCURRENT_CHECKS + extra {
        observe(
            &cfg,
            Some(USER),
            Some(AGENT),
            false,
            &format!("h{i}.example"),
        );
    }
    for _ in 0..extra {
        let e = r.events.recv().await.unwrap();
        assert_eq!(
            (e.outcome, e.reason),
            (GateOutcome::CheckFailed, "check_cap")
        );
    }
    tokio::task::yield_now().await;
    assert_eq!(calls(&r), MAX_CONCURRENT_CHECKS);
}

#[tokio::test(start_paused = true)]
async fn missing_identity_asks_without_calling_and_system_logs_nothing() {
    let mut r = rig(Answer::Say(EgressDecision::Allow));
    let cfg = config(GateMode::Shadow, &r);
    observe(&cfg, None, Some(AGENT), false, "a.example");
    observe(&cfg, Some(USER), None, false, "a.example");
    for _ in 0..2 {
        let e = r.events.recv().await.unwrap();
        let want = (GateOutcome::WouldAsk, "no_agent_identity");
        assert_eq!((e.outcome, e.reason), want);
    }
    observe(&cfg, Some(USER), Some(AGENT), true, "a.example");
    observe(&cfg, None, None, true, "a.example");
    tokio::time::advance(CHECK_TIMEOUT).await;
    assert!(r.events.try_recv().is_err());
    assert_eq!(calls(&r), 0);
}

#[test]
fn gate_mode_defaults_off_and_rejects_unknown_values() {
    let with = |v: &'static str| move |k: &str| (k == VM_GATE_MODE_ENV).then(|| v.to_owned());
    let mode = |v| VmConfig::from_vars(with(v)).map(|c| c.gate_mode);
    assert_eq!(
        VmConfig::from_vars(|_| None).unwrap().gate_mode,
        GateMode::Off
    );
    assert_eq!(mode("off"), Ok(GateMode::Off));
    assert_eq!(mode("shadow"), Ok(GateMode::Shadow));
    assert_eq!(mode("enforce"), Ok(GateMode::Enforce));
    for bad in ["", "Shadow", "on", "true"] {
        assert!(mode(bad).is_err(), "{bad:?}");
    }
}

fn owned_env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let owned: Vec<(String, String)> = pairs
        .iter()
        .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
        .collect();
    move |key| {
        owned
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.clone())
    }
}

#[test]
fn off_refuses_to_start_in_production_unless_opted_out() {
    let off = VmConfig::from_vars(owned_env(&[("NODE_ENV", "production")]));
    assert!(off.is_err(), "production off must not start");
    let opted = [
        ("NODE_ENV", "production"),
        (VM_GATE_MODE_ENV, "off"),
        (VM_GATE_ALLOW_OFF_ENV, "1"),
    ];
    let opted = VmConfig::from_vars(owned_env(&opted)).unwrap();
    assert_eq!(opted.gate_mode, GateMode::Off);
    for mode in ["shadow", "enforce"] {
        let set = [("NODE_ENV", "production"), (VM_GATE_MODE_ENV, mode)];
        assert!(VmConfig::from_vars(owned_env(&set)).is_ok(), "{mode}");
    }
    let dev = [("NODE_ENV", "development"), (VM_GATE_MODE_ENV, "off")];
    let dev = VmConfig::from_vars(owned_env(&dev)).unwrap();
    assert_eq!(dev.gate_mode, GateMode::Off);
}
