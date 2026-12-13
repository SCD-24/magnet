//! The registries path for hosts a user added: off the fixed list, reached only
//! when the proxy has a Guard client (development rules on) and the Guard's `CheckRegistryHost`
//! allows the calling agent. A fake Guard backend behind the real development
//! gate, a local TLS upstream at [`UP`], which is not on the default list.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use guard_proto::guard::v1::DevEgressMode;
use tonic::Code;

use super::added_host_gate;
use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_status, rig_cfg, seen, through, Rig, SPOOFY_GET, UP, V2,
};
use crate::proxy::ProxyConfig;
use crate::test_util::raw;
use crate::vm::ca_tests::guest_connect;
use crate::vm::dev_gate::DevGate;
use crate::vm::dev_gate_tests::FakeDev;
use crate::vm::gate::Who;
use crate::vm::gate_tests::AGENT;
use crate::vm::policy::HostList;
use crate::vm::registry_hosts::{REGISTRY_ALLOW_TTL, REGISTRY_ASKS_PER_VM};
use crate::vm::{GateMode, VmConfig};

/// An added host that is not routed anywhere; it is refused before any dial.
const OTHER: &str = "added.example.org";

/// Connection head of a `nocred` agent of user `u1`.
fn nocred() -> String {
    format!("{V2}MAGNET-AGENT {AGENT} nocred\r\n")
}

/// The rig with a real development gate over a fake Guard answering `answer`
/// to `CheckRegistryHost`, attached as the binary attaches it: with `guard` in
/// mode `shadow` (no shadow checker), without it in mode `off`, which drops it.
async fn added_rig(
    guard: bool,
    answer: Result<bool, Code>,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> (Rig, Arc<FakeDev>) {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    fake.answer_registry(answer);
    let gate: Arc<dyn DevGate> = Arc::new(fake.gate());
    let r = rig_cfg(move |c| {
        if guard {
            c.vm.gate_mode = GateMode::Shadow;
        }
        c.vm.attach_dev_gate(gate);
        tweak(c);
    })
    .await;
    (r, fake)
}

/// Asserts that `CONNECT target` from `head` is refused with `reason`.
async fn assert_refused(r: &Rig, head: &str, target: &str, reason: &str) {
    let req = format!("{head}CONNECT {target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    let (status, text) = raw(r.vm, &req).await;
    assert_eq!(status, 403, "{target}: {text}");
    assert_has(&text, format!(r#"{{"reason":"{reason}"}}"#));
}

/// The fetched head of an intercepted GET to [`UP`] on a `nocred` connection.
async fn fetch(r: &Rig) -> String {
    through(r.vm, &nocred(), &r.proxy_root, SPOOFY_GET).await
}

#[tokio::test]
async fn a_fixed_host_never_asks_the_guard() {
    let listed = |c: &mut ProxyConfig| c.vm.registry_allowlist = HostList::parse(UP).unwrap();
    let (r, fake) = added_rig(true, Ok(true), listed).await;
    assert_status(&fetch(&r).await, 200);
    assert_eq!(fake.registry_asks(), 0);
}

#[tokio::test]
async fn an_added_host_is_intercepted_without_a_credential() {
    let (r, fake) = added_rig(true, Ok(true), |_| {}).await;
    assert_status(&fetch(&r).await, 200);
    let up = seen(&r.log);
    assert_eq!(up.len(), 1, "{up:?}");
    assert_lacks(&up[0], &["authorization", "cookie", "fake-secret-value"]);
    assert_eq!(r.store.index_reads.load(Ordering::SeqCst), 0);
    assert_eq!(r.store.record_reads.load(Ordering::SeqCst), 0);
    assert_eq!(fake.registry_asks(), 1);
}

#[tokio::test]
async fn a_refusal_or_a_guard_error_is_registry_not_allowed() {
    for answer in [Ok(false), Err(Code::Unavailable), Err(Code::NotFound)] {
        let (r, fake) = added_rig(true, answer, |_| {}).await;
        assert_refused(&r, &nocred(), &format!("{UP}:443"), "registry_not_allowed").await;
        assert_eq!(fake.registry_asks(), 1, "{answer:?}");
        assert_eq!(seen(&r.log), Vec::<String>::new());
    }
}

#[tokio::test]
async fn one_vm_asks_the_guard_at_most_its_bound() {
    let (r, fake) = added_rig(true, Ok(false), |_| {}).await;
    for i in 0..REGISTRY_ASKS_PER_VM + 4 {
        let target = format!("h{i}.example.org:443");
        assert_refused(&r, &nocred(), &target, "registry_not_allowed").await;
    }
    assert_eq!(fake.registry_asks(), REGISTRY_ASKS_PER_VM);
    let other_vm = format!("MAGNET-VM 2 VM02 u1\r\nMAGNET-AGENT {AGENT} nocred\r\n");
    assert_refused(
        &r,
        &other_vm,
        &format!("{OTHER}:443"),
        "registry_not_allowed",
    )
    .await;
    assert_eq!(fake.registry_asks(), REGISTRY_ASKS_PER_VM + 1, "own bound");
}

#[tokio::test]
async fn a_refused_host_is_not_asked_again_at_once() {
    let (r, fake) = added_rig(true, Ok(false), |_| {}).await;
    for _ in 0..3 {
        assert_refused(&r, &nocred(), &format!("{UP}:443"), "registry_not_allowed").await;
    }
    assert_eq!(fake.registry_asks(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_guard_timeout_is_registry_not_allowed() {
    let (r, fake) = added_rig(true, Ok(true), |_| {}).await;
    *fake.hang.lock().unwrap() = true;
    assert_refused(&r, &nocred(), &format!("{UP}:443"), "registry_not_allowed").await;
    assert_eq!(fake.registry_asks(), 1);
}

#[tokio::test]
async fn an_unattended_run_reaches_fixed_hosts_only() {
    let listed = |c: &mut ProxyConfig| c.vm.registry_allowlist = HostList::parse(UP).unwrap();
    let (r, fake) = added_rig(true, Ok(false), listed).await;
    assert_refused(
        &r,
        &nocred(),
        &format!("{OTHER}:443"),
        "registry_not_allowed",
    )
    .await;
    assert_status(&fetch(&r).await, 200);
    assert_eq!(fake.registry_asks(), 1);
}

#[tokio::test(start_paused = true)]
async fn after_an_allow_a_refusal_applies_once_5_seconds_passed() {
    let (r, fake) = added_rig(true, Ok(true), |_| {}).await;
    assert_status(&fetch(&r).await, 200);
    fake.answer_registry(Ok(false));
    let (_s, head) = guest_connect(r.vm, &nocred(), UP).await;
    assert_status(&head, 200);
    assert_eq!(fake.registry_asks(), 1, "the allow is reused");
    tokio::time::advance(REGISTRY_ALLOW_TTL).await;
    assert_refused(&r, &nocred(), &format!("{UP}:443"), "registry_not_allowed").await;
    assert_eq!(fake.registry_asks(), 2);
}

#[tokio::test]
async fn no_guard_client_never_asks() {
    let (r, fake) = added_rig(false, Ok(true), |_| {}).await;
    assert_refused(&r, &nocred(), &format!("{UP}:443"), "registry_not_allowed").await;
    assert_eq!(fake.registry_asks(), 0);
}

#[tokio::test]
async fn a_caller_without_a_user_is_never_asked() {
    let (r, fake) = added_rig(true, Ok(true), |_| {}).await;
    let v1 = format!("MAGNET-VM 1 VM01\r\nMAGNET-AGENT {AGENT} nocred\r\n");
    assert_refused(&r, &v1, &format!("{UP}:443"), "registry_not_allowed").await;
    assert_eq!(fake.registry_asks(), 0);
}

#[test]
fn only_an_agent_caller_with_a_guard_client_gets_the_gate() {
    let fake = FakeDev::new(Ok(DevEgressMode::None));
    let mut config = VmConfig::from_vars(|_| None).unwrap();
    config.attach_dev_gate(Arc::new(fake.gate()));
    let agent = Who {
        user: Some("u1"),
        agent: Some(AGENT),
        system: false,
        attached_secrets: true,
        shared_root: false,
        placement_failure: None,
    };
    assert!(added_host_gate(&config, &agent).is_none(), "mode off");
    config.gate_mode = GateMode::Shadow;
    config.attach_dev_gate(Arc::new(fake.gate()));
    assert!(added_host_gate(&config, &agent).is_some());
    let system = Who {
        system: true,
        agent: None,
        ..agent
    };
    let no_user = Who {
        user: None,
        ..agent
    };
    let no_agent = Who {
        agent: None,
        ..agent
    };
    for who in [system, no_user, no_agent] {
        assert!(added_host_gate(&config, &who).is_none());
    }
}

#[tokio::test]
async fn a_denied_host_and_another_port_are_refused_without_asking() {
    let denied = |c: &mut ProxyConfig| c.vm.denylist = HostList::parse(UP).unwrap();
    let (r, fake) = added_rig(true, Ok(true), denied).await;
    assert_refused(&r, &nocred(), &format!("{UP}:443"), "destination_denied").await;
    let (r2, fake2) = added_rig(true, Ok(true), |_| {}).await;
    assert_refused(&r2, &nocred(), &format!("{UP}:8443"), "port_not_allowed").await;
    assert_eq!(fake.registry_asks() + fake2.registry_asks(), 0);
}

#[tokio::test]
async fn an_allowed_added_host_without_a_ca_is_unavailable() {
    let (r, fake) = added_rig(true, Ok(true), |c| c.vm.ca = None).await;
    assert_refused(&r, &nocred(), &format!("{UP}:443"), "registry_unavailable").await;
    assert_eq!(fake.registry_asks(), 1);
    assert_eq!(seen(&r.log), Vec::<String>::new());
}
