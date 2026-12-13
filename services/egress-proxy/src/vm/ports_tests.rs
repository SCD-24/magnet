//! Non-web port policy: the switch, its env parsing, the gate key per port and
//! the idle timeout per port class.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use guard_proto::guard::v1::EgressApprovalResult;
use tonic::Status;

use super::gate::{enforce_at, EnforceGate, GateBackend, GuardAnswer, Who};
use super::gate_tests::{AGENT, ALLOW, ASK, USER};
use super::policy::HostList;
use super::ports::{
    check_connect, guard_port, DEFAULT_MAX_CONNS_PER_VM_NON_WEB, DEFAULT_NON_WEB_IDLE_SECS,
    VM_ALLOW_NON_WEB_PORTS_ENV, VM_NON_WEB_IDLE_ENV,
};
use super::{GateMode, VmConfig, DEFAULT_MAX_CONNS_PER_VM, VM_MAX_CONNS_PER_VM_ENV};
use crate::decision::{APPROVAL_REQUIRED, DESTINATION_NOT_ALLOWED, PORT_NOT_ALLOWED};

const GIT: &str = "git.example.com";

/// Allows exactly the listed `(host, wire port)` pairs, as the Guard keys them,
/// and records what it was asked and what it raised.
pub(crate) struct KeyedGuard {
    allowed: Vec<(String, u16)>,
    pub(crate) asked: Mutex<Vec<(String, u16)>>,
    pub(crate) raised: Mutex<Vec<(String, u16)>>,
}

impl KeyedGuard {
    pub(crate) fn allowing(allowed: &[(&str, u16)]) -> Arc<Self> {
        Arc::new(Self {
            allowed: allowed.iter().map(|(h, p)| ((*h).to_owned(), *p)).collect(),
            asked: Mutex::new(Vec::new()),
            raised: Mutex::new(Vec::new()),
        })
    }

    pub(crate) fn gate(self: &Arc<Self>) -> Arc<EnforceGate> {
        Arc::new(EnforceGate::new(self.clone()))
    }
}

#[tonic::async_trait]
impl GateBackend for KeyedGuard {
    async fn check(&self, _: &str, _: &str, host: &str, port: u16) -> Result<GuardAnswer, Status> {
        self.asked.lock().unwrap().push((host.to_owned(), port));
        let key = (host.to_owned(), port);
        Ok(if self.allowed.contains(&key) {
            ALLOW
        } else {
            ASK
        })
    }

    async fn raise(
        &self,
        _: &str,
        _: &str,
        host: &str,
        port: u16,
    ) -> Result<EgressApprovalResult, Status> {
        self.raised.lock().unwrap().push((host.to_owned(), port));
        Ok(EgressApprovalResult::Raised)
    }
}

fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
    move |k| {
        pairs
            .iter()
            .find(|(n, _)| *n == k)
            .map(|(_, v)| (*v).to_owned())
    }
}

fn switched_on(mode: GateMode) -> VmConfig {
    let mut cfg = VmConfig::from_vars(env(&[(VM_ALLOW_NON_WEB_PORTS_ENV, "1")])).unwrap();
    cfg.gate_mode = mode;
    cfg
}

#[test]
fn switch_defaults_off_and_keeps_443_only_connect_and_64_conns() {
    let cfg = VmConfig::from_vars(|_| None).unwrap();
    assert!(!cfg.ports.non_web);
    assert_eq!(cfg.max_conns_per_vm, DEFAULT_MAX_CONNS_PER_VM);
    assert_eq!(cfg.max_conns_per_vm, 64);
    for mode in [GateMode::Off, GateMode::Shadow, GateMode::Enforce] {
        let cfg = VmConfig {
            gate_mode: mode,
            ..cfg.clone()
        };
        assert_eq!(check_connect(&cfg, false, 443), Ok(()));
        for port in [0, 22, 80, 8443] {
            assert_eq!(check_connect(&cfg, false, port), Err(PORT_NOT_ALLOWED));
        }
    }
}

#[test]
fn switch_env_parsing() {
    for on in ["1", "true"] {
        let cfg =
            VmConfig::from_vars(move |k| (k == VM_ALLOW_NON_WEB_PORTS_ENV).then(|| on.into()));
        assert!(cfg.unwrap().ports.non_web, "{on}");
    }
    for off in ["0", "false"] {
        let cfg =
            VmConfig::from_vars(move |k| (k == VM_ALLOW_NON_WEB_PORTS_ENV).then(|| off.into()));
        assert!(!cfg.unwrap().ports.non_web, "{off}");
    }
    for bad in ["yes", "", "2"] {
        let cfg =
            VmConfig::from_vars(move |k| (k == VM_ALLOW_NON_WEB_PORTS_ENV).then(|| bad.into()));
        assert!(cfg.is_err(), "{bad:?}");
    }
}

#[test]
fn switch_on_raises_conns_default_and_reads_non_web_idle() {
    let on = switched_on(GateMode::Off);
    assert_eq!(on.max_conns_per_vm, DEFAULT_MAX_CONNS_PER_VM_NON_WEB);
    assert_eq!(on.max_conns_per_vm, 256);
    let idle = Duration::from_secs(DEFAULT_NON_WEB_IDLE_SECS);
    assert_eq!(
        (on.ports.non_web_idle, idle),
        (idle, Duration::from_hours(1))
    );
    let set = env(&[
        (VM_ALLOW_NON_WEB_PORTS_ENV, "1"),
        (VM_MAX_CONNS_PER_VM_ENV, "8"),
        (VM_NON_WEB_IDLE_ENV, "60"),
    ]);
    let cfg = VmConfig::from_vars(set).unwrap();
    assert_eq!(cfg.max_conns_per_vm, 8);
    assert_eq!(cfg.ports.non_web_idle, Duration::from_mins(1));
    let bad = env(&[
        (VM_ALLOW_NON_WEB_PORTS_ENV, "1"),
        (VM_NON_WEB_IDLE_ENV, "0"),
    ]);
    assert!(VmConfig::from_vars(bad).is_err());
    let ignored_when_off = env(&[(VM_NON_WEB_IDLE_ENV, "x")]);
    assert!(VmConfig::from_vars(ignored_when_off).is_ok());
}

#[test]
fn switch_on_opens_non_web_ports_only_behind_an_enforcing_gate_for_agents() {
    let enforce = switched_on(GateMode::Enforce);
    for port in [22, 80, 443, 5432, 65535] {
        assert_eq!(check_connect(&enforce, false, port), Ok(()), "{port}");
    }
    assert_eq!(check_connect(&enforce, false, 0), Err(PORT_NOT_ALLOWED));
    assert_eq!(check_connect(&enforce, true, 22), Err(PORT_NOT_ALLOWED));
    assert_eq!(check_connect(&enforce, true, 80), Ok(()));
    for mode in [GateMode::Off, GateMode::Shadow] {
        let cfg = switched_on(mode);
        assert_eq!(check_connect(&cfg, false, 22), Err(PORT_NOT_ALLOWED));
        assert_eq!(check_connect(&cfg, false, 80), Ok(()));
        assert_eq!(check_connect(&cfg, false, 443), Ok(()));
    }
}

#[test]
fn idle_timeout_by_port_class() {
    let cfg = switched_on(GateMode::Enforce);
    let web = cfg.tunnel_idle;
    assert_eq!(web, Duration::from_mins(5));
    assert_eq!(cfg.ports.idle_for(web, 443), web);
    assert_eq!(cfg.ports.idle_for(web, 80), web);
    assert_eq!(cfg.ports.idle_for(web, 22), Duration::from_hours(1));
}

#[test]
fn web_ports_go_to_the_guard_unspecified_and_others_as_themselves() {
    assert_eq!((guard_port(443), guard_port(80)), (0, 0));
    assert_eq!((guard_port(22), guard_port(8443)), (22, 8443));
}

#[tokio::test(start_paused = true)]
async fn a_host_allow_never_covers_another_port() {
    let guard = KeyedGuard::allowing(&[(GIT, 0)]);
    let gate = guard.gate();
    gate.admit(USER, AGENT, GIT).await.unwrap();
    assert!(gate.admit_at(USER, AGENT, GIT, 80).await.is_ok());
    assert_eq!(
        guard.asked.lock().unwrap().len(),
        1,
        "80 shares 443's cache"
    );
    let refused = gate.admit_at(USER, AGENT, GIT, 22).await;
    assert_eq!(refused.err(), Some(APPROVAL_REQUIRED));
    assert_eq!(*guard.raised.lock().unwrap(), vec![(GIT.to_owned(), 22)]);
    let asked = guard.asked.lock().unwrap().clone();
    assert_eq!(asked, vec![(GIT.to_owned(), 0), (GIT.to_owned(), 22)]);
}

#[tokio::test(start_paused = true)]
async fn a_host_port_allow_admits_that_port_only() {
    let guard = KeyedGuard::allowing(&[(GIT, 22)]);
    let gate = guard.gate();
    assert!(gate.admit_at(USER, AGENT, GIT, 22).await.is_ok());
    let other = gate.admit_at(USER, AGENT, GIT, 2222).await;
    assert_eq!(other.err(), Some(APPROVAL_REQUIRED));
    let web = gate.admit(USER, AGENT, GIT).await;
    assert_eq!(web.err(), Some(APPROVAL_REQUIRED));
}

#[tokio::test]
async fn system_traffic_stays_web_only_even_when_listed() {
    let mut cfg = switched_on(GateMode::Enforce);
    cfg.system_allowlist = HostList::parse(GIT).unwrap();
    let who = Who {
        user: None,
        agent: None,
        system: true,
        attached_secrets: true,
        shared_root: false,
        placement_failure: None,
    };
    assert!(enforce_at(&cfg, who, GIT, 443).await.is_ok());
    assert_eq!(
        enforce_at(&cfg, who, GIT, 22).await.err(),
        Some(PORT_NOT_ALLOWED)
    );
    let unlisted = enforce_at(&cfg, who, "other.example", 443).await.err();
    assert_eq!(unlisted, Some(DESTINATION_NOT_ALLOWED));
}
