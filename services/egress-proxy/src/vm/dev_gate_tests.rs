//! Development gate against a fake Guard: mapping, caching, and the start switch.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use guard_proto::guard::v1::{DevEgressMode, RefUpdate};
use tonic::{Code, Status};

use super::dev_gate::{DevBackend, DevGate, DevMode, GuardDevGate};
use super::gate::Who;
use super::shadow::{CHECK_TIMEOUT, GUARD_URL_ENV, MAX_CACHE_ENTRIES};
use super::{VmConfig, NATIVE_DEVELOPMENT_ENV};
use crate::decision::{
    ReasonCode, DEV_GATE_UNAVAILABLE, DEV_IP_LITERAL, NO_AGENT_IDENTITY, PUSH_BASE_BRANCH,
    PUSH_NOT_GATE_COMMIT, PUSH_NO_PLAN, PUSH_REF_DELETE, PUSH_REF_NOT_ALLOWED, PUSH_UNREADABLE,
    USE_CONNECTOR,
};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const WHO: Who<'static> = Who {
    user: Some(USER),
    agent: Some(AGENT),
    system: false,
};

/// Answers as scripted and counts the calls it receives.
pub(crate) struct FakeDev {
    mode: Mutex<Result<DevEgressMode, Code>>,
    push: Mutex<(bool, &'static str)>,
    /// Every call waits forever while set.
    pub(crate) hang: Mutex<bool>,
    last_host: Mutex<String>,
    modes: AtomicUsize,
    pushes: AtomicUsize,
    /// The `CheckRegistryHost` answer; starts refused.
    registry: Mutex<Result<bool, Code>>,
    /// User, agent and host of each `CheckRegistryHost` call.
    registry_asked: Mutex<Vec<(String, String, String)>>,
}

impl FakeDev {
    pub(crate) fn new(mode: Result<DevEgressMode, Code>) -> Arc<Self> {
        Arc::new(Self {
            mode: Mutex::new(mode),
            push: Mutex::new((true, "")),
            hang: Mutex::new(false),
            last_host: Mutex::new(String::new()),
            modes: AtomicUsize::new(0),
            pushes: AtomicUsize::new(0),
            registry: Mutex::new(Ok(false)),
            registry_asked: Mutex::default(),
        })
    }

    pub(crate) fn gate(self: &Arc<Self>) -> GuardDevGate {
        GuardDevGate::new(self.clone())
    }

    fn modes(&self) -> usize {
        self.modes.load(Ordering::SeqCst)
    }

    /// Sets the `CheckRegistryHost` answer.
    pub(crate) fn answer_registry(&self, answer: Result<bool, Code>) {
        *self.registry.lock().unwrap() = answer;
    }

    /// How many `CheckRegistryHost` calls were made.
    pub(crate) fn registry_asks(&self) -> usize {
        self.registry_asked.lock().unwrap().len()
    }
}

#[tonic::async_trait]
impl DevBackend for FakeDev {
    async fn dev_egress(&self, _: &str, _: &str, host: &str) -> Result<DevEgressMode, Status> {
        self.modes.fetch_add(1, Ordering::SeqCst);
        host.clone_into(&mut self.last_host.lock().unwrap());
        if *self.hang.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        let scripted = *self.mode.lock().unwrap();
        scripted.map_err(|c| Status::new(c, "fake"))
    }

    async fn push(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &str,
        _: &[RefUpdate],
    ) -> Result<(bool, String), Status> {
        self.pushes.fetch_add(1, Ordering::SeqCst);
        let (allowed, reason) = *self.push.lock().unwrap();
        Ok((allowed, reason.to_owned()))
    }

    async fn check_registry_host(
        &self,
        user: &str,
        agent: &str,
        host: &str,
    ) -> Result<bool, Status> {
        let asked = (user.to_owned(), agent.to_owned(), host.to_owned());
        self.registry_asked.lock().unwrap().push(asked);
        if *self.hang.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        let scripted = *self.registry.lock().unwrap();
        scripted.map_err(|c| Status::new(c, "fake"))
    }
}

fn update() -> Vec<RefUpdate> {
    vec![RefUpdate {
        r#ref: "refs/heads/feature".into(),
        old_sha: "0".repeat(40),
        new_sha: "1".repeat(40),
    }]
}

#[tokio::test(start_paused = true)]
async fn each_mode_maps_and_refuse_is_cached_too() {
    for (mode, want) in [
        (DevEgressMode::None, DevMode::None),
        (DevEgressMode::ApiReadOnly, DevMode::ApiReadOnly),
        (DevEgressMode::GitPushRule, DevMode::GitPushRule),
        (DevEgressMode::Refuse, DevMode::Refuse),
    ] {
        let fake = FakeDev::new(Ok(mode));
        let gate = fake.gate();
        assert_eq!(gate.mode(&WHO, "h.example").await, Ok(want));
        assert_eq!(gate.mode(&WHO, "h.example").await, Ok(want));
        assert_eq!(fake.modes(), 1, "{mode:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_unspecified_mode_is_unavailable() {
    let fake = FakeDev::new(Ok(DevEgressMode::Unspecified));
    assert_eq!(
        fake.gate().mode(&WHO, "h.example").await,
        Err(DEV_GATE_UNAVAILABLE)
    );
}

#[tokio::test(start_paused = true)]
async fn the_answer_is_kept_30_seconds_per_agent_and_host() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    assert!(gate.mode(&WHO, "a.example").await.is_ok());
    tokio::time::advance(Duration::from_secs(29)).await;
    assert!(gate.mode(&WHO, "a.example").await.is_ok());
    assert_eq!(fake.modes(), 1);
    assert!(gate.mode(&WHO, "b.example").await.is_ok());
    assert_eq!(fake.modes(), 2);
    tokio::time::advance(Duration::from_secs(2)).await;
    assert!(gate.mode(&WHO, "a.example").await.is_ok());
    assert_eq!(fake.modes(), 3);
}

#[tokio::test(start_paused = true)]
async fn the_host_is_normalised_for_the_key_and_the_call() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    assert!(gate.mode(&WHO, "Git.Example.").await.is_ok());
    assert!(gate.mode(&WHO, "git.example").await.is_ok());
    assert_eq!(fake.modes(), 1);
    assert_eq!(*fake.last_host.lock().unwrap(), "git.example");
}

#[tokio::test(start_paused = true)]
async fn the_cache_stops_growing_at_its_cap() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    for i in 0..=MAX_CACHE_ENTRIES {
        assert!(gate.mode(&WHO, &format!("h{i}.example")).await.is_ok());
    }
    let before = fake.modes();
    assert!(gate.mode(&WHO, "h0.example").await.is_ok());
    assert_eq!(fake.modes(), before, "first entry stays cached");
    assert!(gate
        .mode(&WHO, &format!("h{MAX_CACHE_ENTRIES}.example"))
        .await
        .is_ok());
    assert_eq!(
        fake.modes(),
        before + 1,
        "the entry over the cap was not stored"
    );
}

#[tokio::test(start_paused = true)]
async fn no_agent_no_user_or_a_system_caller_is_none_without_a_call() {
    let fake = FakeDev::new(Ok(DevEgressMode::Refuse));
    let gate = fake.gate();
    let no_agent = Who { agent: None, ..WHO };
    let no_user = Who { user: None, ..WHO };
    let system = Who {
        system: true,
        agent: None,
        ..WHO
    };
    for who in [no_agent, no_user, system] {
        assert_eq!(gate.mode(&who, "h.example").await, Ok(DevMode::None));
    }
    assert_eq!(fake.modes(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_error_is_unavailable_and_never_cached() {
    let fake = FakeDev::new(Err(Code::Unavailable));
    let gate = fake.gate();
    assert_eq!(
        gate.mode(&WHO, "h.example").await,
        Err(DEV_GATE_UNAVAILABLE)
    );
    assert_eq!(
        gate.mode(&WHO, "h.example").await,
        Err(DEV_GATE_UNAVAILABLE)
    );
    assert_eq!(fake.modes(), 2);
    *fake.mode.lock().unwrap() = Ok(DevEgressMode::GitPushRule);
    assert_eq!(gate.mode(&WHO, "h.example").await, Ok(DevMode::GitPushRule));
}

#[tokio::test(start_paused = true)]
async fn a_hanging_guard_times_out_as_unavailable() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    *fake.hang.lock().unwrap() = true;
    let gate = fake.gate();
    let ask = gate.mode(&WHO, "h.example");
    tokio::pin!(ask);
    tokio::time::advance(CHECK_TIMEOUT + Duration::from_millis(1)).await;
    assert_eq!(ask.await, Err(DEV_GATE_UNAVAILABLE));
}

#[tokio::test(start_paused = true)]
async fn push_reasons_map_and_an_unknown_one_is_unreadable() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    for (reason, want) in [
        ("push_no_plan", PUSH_NO_PLAN),
        ("push_ref_not_allowed", PUSH_REF_NOT_ALLOWED),
        ("push_base_branch", PUSH_BASE_BRANCH),
        ("push_ref_delete", PUSH_REF_DELETE),
        ("push_not_gate_commit", PUSH_NOT_GATE_COMMIT),
        ("something_new", PUSH_UNREADABLE),
        ("", PUSH_UNREADABLE),
    ] {
        *fake.push.lock().unwrap() = (false, reason);
        let got = gate
            .check_push(&WHO, "h.example", "/r.git", &update())
            .await;
        assert_eq!(got, Err(want), "{reason:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_push_is_asked_every_time_and_allowed_is_ok() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let gate = fake.gate();
    for _ in 0..2 {
        assert_eq!(
            gate.check_push(&WHO, "h.example", "/r", &update()).await,
            Ok(())
        );
    }
    assert_eq!(fake.pushes.load(Ordering::SeqCst), 2);
}

#[tokio::test(start_paused = true)]
async fn a_push_without_identity_is_refused_without_a_call() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let system = Who {
        system: true,
        ..WHO
    };
    let got = fake
        .gate()
        .check_push(&system, "h.example", "/r", &update())
        .await;
    assert_eq!(got, Err(NO_AGENT_IDENTITY));
    assert_eq!(fake.pushes.load(Ordering::SeqCst), 0);
}

#[tokio::test(start_paused = true)]
async fn registry_host_asks_with_user_agent_and_normalised_host() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    fake.answer_registry(Ok(true));
    assert!(
        fake.gate()
            .check_registry_host("VM01", &WHO, "Pkg.Example.Org.")
            .await
    );
    let asked = fake.registry_asked.lock().unwrap().clone();
    let want = (
        USER.to_owned(),
        AGENT.to_owned(),
        "pkg.example.org".to_owned(),
    );
    assert_eq!(asked, vec![want]);
}

#[tokio::test(start_paused = true)]
async fn registry_host_error_and_timeout_are_not_allowed() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    fake.answer_registry(Err(Code::Unavailable));
    let gate = fake.gate();
    assert!(
        !gate
            .check_registry_host("VM01", &WHO, "pkg.example.org")
            .await
    );
    fake.answer_registry(Ok(true));
    *fake.hang.lock().unwrap() = true;
    let ask = gate.check_registry_host("VM01", &WHO, "pkg.example.org");
    tokio::pin!(ask);
    tokio::time::advance(CHECK_TIMEOUT + Duration::from_millis(1)).await;
    assert!(!ask.await);
    assert_eq!(fake.registry_asks(), 2);
}

#[tokio::test(start_paused = true)]
async fn registry_host_without_identity_is_not_allowed_without_a_call() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    fake.answer_registry(Ok(true));
    let gate = fake.gate();
    let system = Who {
        system: true,
        ..WHO
    };
    for who in [
        Who { agent: None, ..WHO },
        Who { user: None, ..WHO },
        system,
    ] {
        assert!(
            !gate
                .check_registry_host("VM01", &who, "pkg.example.org")
                .await
        );
    }
    assert_eq!(fake.registry_asks(), 0);
}

#[test]
fn the_switch_reads_true_and_1_in_any_case_and_nothing_else() {
    for on in ["true", "1", " TRUE ", "True"] {
        let cfg = VmConfig::from_vars(|k| match k {
            NATIVE_DEVELOPMENT_ENV => Some(on.to_owned()),
            GUARD_URL_ENV => Some("https://guard.example:4201".to_owned()),
            _ => None,
        });
        assert!(cfg.unwrap().dev_rules, "{on:?}");
    }
    for off in ["false", "0", "", "yes", "2"] {
        let cfg = VmConfig::from_vars(|k| (k == NATIVE_DEVELOPMENT_ENV).then(|| off.to_owned()));
        assert!(!cfg.unwrap().dev_rules, "{off:?}");
    }
    assert!(!VmConfig::from_vars(|_| None).unwrap().dev_rules);
}

#[test]
fn on_without_a_guard_url_refuses_to_start() {
    for url in [None, Some("  ")] {
        let err = VmConfig::from_vars(|k| match k {
            NATIVE_DEVELOPMENT_ENV => Some("true".to_owned()),
            GUARD_URL_ENV => url.map(str::to_owned),
            _ => None,
        })
        .unwrap_err();
        assert!(err.contains(GUARD_URL_ENV), "{err}");
    }
}

#[test]
fn the_new_reason_codes_keep_their_exact_strings() {
    let all: [(ReasonCode, &str); 9] = [
        (USE_CONNECTOR, "use_connector"),
        (PUSH_NO_PLAN, "push_no_plan"),
        (PUSH_REF_NOT_ALLOWED, "push_ref_not_allowed"),
        (PUSH_BASE_BRANCH, "push_base_branch"),
        (PUSH_REF_DELETE, "push_ref_delete"),
        (PUSH_UNREADABLE, "push_unreadable"),
        (DEV_GATE_UNAVAILABLE, "dev_gate_unavailable"),
        (DEV_IP_LITERAL, "dev_ip_literal"),
        (PUSH_NOT_GATE_COMMIT, "push_not_gate_commit"),
    ];
    for (code, text) in all {
        assert_eq!(code.0, text);
    }
}
