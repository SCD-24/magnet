//! The enforcing gate through the VM listener, with a fake Guard backend. No test here runs the
//! proxy against a real Policy Guard.

use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{sleep, Instant};
use tonic::Code;

use super::vm_intercept_tests::rig_cfg;
use super::vm_tests::{capture_logs, captured, echo_harness, vm_harness};
use super::ProxyConfig;
use crate::test_util::raw;
use crate::vm::ca_tests::{guest_connect, guest_tls};
use crate::vm::gate::{warn_if_no_system_hosts, EnforceGate, RECHECK_EVERY};
use crate::vm::gate_tests::{FakeGuard, Reply, AGENT, ALLOW, ASK, USER_CONTROL};
use crate::vm::policy::HostList;
use crate::vm::shadow::ShadowChecker;
use crate::vm::{GateMode, VmConfig};

const UP: &str = "up.test";
const SYSTEM: &str = "MAGNET-VM 1 VM01\r\nMAGNET-AGENT system\r\n";
const NO_AGENT: &str = "MAGNET-VM 2 VM01 u1\r\n";
const WARNING: &str = "egress.vm_system_allowlist_empty";

fn agent_head() -> String {
    format!("{NO_AGENT}MAGNET-AGENT {AGENT}\r\n")
}

fn connect_req(head: &str) -> String {
    format!("{head}CONNECT {UP}:443 HTTP/1.1\r\nHost: {UP}:443\r\nConnection: close\r\n\r\n")
}

fn get_req(head: &str, host: &str) -> String {
    format!("{head}GET http://{host}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
}

fn enforcing(gate: Arc<EnforceGate>) -> impl FnOnce(&mut ProxyConfig) {
    move |c| {
        c.vm.gate_mode = GateMode::Enforce;
        c.vm.gate = Some(gate);
    }
}

fn assert_refused(reply: &(u16, String), reason: &str) {
    assert_eq!(reply.0, 403, "{}", reply.1);
    let body = format!(r#"{{"reason":"{reason}"}}"#);
    assert!(reply.1.contains(&body), "{reason}: {}", reply.1);
}

async fn open(h: &crate::test_util::Harness) -> TcpStream {
    let head = agent_head();
    let (s, resp) = guest_connect(h.vm, &head, UP).await;
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    s
}

async fn echoes(s: &mut TcpStream) {
    s.write_all(b"ping").await.unwrap();
    let mut back = [0u8; 4];
    s.read_exact(&mut back).await.unwrap();
    assert_eq!(&back, b"ping");
}

/// Waits for the peer to close and returns when it did.
async fn closed_after(s: &mut TcpStream, started: Instant) -> Duration {
    let mut rest = Vec::new();
    let _ = s.read_to_end(&mut rest).await;
    started.elapsed()
}

#[tokio::test]
async fn connect_and_plain_get_a_refusal_and_one_card_then_pass_after_approval() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let h = echo_harness(enforcing(guard.gate())).await;
    let head = agent_head();
    assert_refused(&raw(h.vm, &connect_req(&head)).await, "approval_required");
    assert_refused(&raw(h.vm, &connect_req(&head)).await, "approval_required");
    assert_eq!(FakeGuard::count(&guard.cards), 1);
    guard.answer(Reply::Say(ALLOW));
    echoes(&mut open(&h).await).await;

    let guard = FakeGuard::new(Reply::Say(ASK));
    let h = vm_harness(enforcing(guard.gate())).await;
    let get = get_req(&head, UP);
    assert_refused(&raw(h.vm, &get).await, "approval_required");
    assert_eq!(FakeGuard::count(&guard.cards), 1);
    assert!(h.log.lock().unwrap().is_empty());
    guard.answer(Reply::Say(ALLOW));
    assert_eq!(raw(h.vm, &get).await.0, 200);
}

#[tokio::test]
async fn guard_outage_refuses_both_request_kinds() {
    let guard = FakeGuard::new(Reply::Fail(Code::Unavailable));
    let h = vm_harness(enforcing(guard.gate())).await;
    let head = agent_head();
    assert_refused(&raw(h.vm, &connect_req(&head)).await, "gate_unavailable");
    assert_refused(&raw(h.vm, &get_req(&head, UP)).await, "gate_unavailable");
}

#[tokio::test]
async fn results_with_no_card_refuse_with_their_own_reason() {
    use guard_proto::guard::v1::EgressApprovalResult;
    for (result, reason) in [
        (EgressApprovalResult::NoRun, "no_active_run"),
        (EgressApprovalResult::Denied, "approval_denied"),
        (
            EgressApprovalResult::Unattended,
            "unattended_destination_not_allowed",
        ),
    ] {
        let guard = FakeGuard::new(Reply::Say(ASK));
        guard.raising(Reply::Say(result));
        let h = vm_harness(enforcing(guard.gate())).await;
        let reply = raw(h.vm, &connect_req(&agent_head())).await;
        assert_refused(&reply, reason);
        assert_eq!(FakeGuard::count(&guard.cards), 0);
    }
}

#[tokio::test]
async fn no_agent_identity_is_refused_and_asks_nothing() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let h = vm_harness(enforcing(guard.gate())).await;
    let reply = raw(h.vm, &connect_req(NO_AGENT)).await;
    assert_refused(&reply, "no_agent_identity");
    assert_refused(
        &raw(h.vm, &get_req(NO_AGENT, UP)).await,
        "no_agent_identity",
    );
    assert_eq!(FakeGuard::count(&guard.checks), 0);
}

#[tokio::test]
async fn system_marker_reaches_only_allowlisted_hosts() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let gate = guard.gate();
    let h = vm_harness(move |c| {
        enforcing(gate)(c);
        c.vm.system_allowlist = HostList::parse(UP).unwrap();
    })
    .await;
    assert_eq!(raw(h.vm, &get_req(SYSTEM, UP)).await.0, 200);
    let other = raw(h.vm, &get_req(SYSTEM, "other.test")).await;
    assert_refused(&other, "destination_not_allowed");
    assert_eq!(FakeGuard::count(&guard.checks), 0);
}

#[tokio::test]
async fn user_control_passes_and_logs_distinctly() {
    capture_logs();
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let h = vm_harness(enforcing(guard.gate())).await;
    let get = get_req(&agent_head(), UP);
    assert_eq!(raw(h.vm, &get).await.0, 200);
    assert!(!captured().contains("user_control"), "{}", captured());
    let guard = FakeGuard::new(Reply::Say(USER_CONTROL));
    let h = vm_harness(enforcing(guard.gate())).await;
    assert_eq!(raw(h.vm, &get).await.0, 200);
    let logs = captured();
    let line = logs.lines().find(|l| l.contains("user_control"));
    let line = line.unwrap_or_else(|| panic!("no user_control line: {logs}"));
    assert!(
        line.contains(r#"gate="enforce""#) && line.contains(AGENT),
        "{line}"
    );
}

#[tokio::test(start_paused = true)]
async fn tunnel_is_cut_when_the_grant_ends_and_logs_why() {
    capture_logs();
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    let h = echo_harness(enforcing(gate.clone())).await;
    let mut s = open(&h).await;
    let started = Instant::now();
    echoes(&mut s).await;
    guard.answer(Reply::Say(ASK));
    assert_eq!(closed_after(&mut s, started).await, RECHECK_EVERY);
    sleep(Duration::from_secs(1)).await;
    assert_eq!(gate.live_tunnels(), 0);
    let logs = captured();
    let closed = logs.lines().find(|l| l.contains("egress.tunnel_closed"));
    let closed = closed.unwrap_or_else(|| panic!("no closed line: {logs}"));
    assert!(closed.contains("cause=grant_ended"), "{closed}");
    assert!(
        closed.contains("bytes_up=4") && closed.contains("bytes_down=4"),
        "{closed}"
    );
}

#[tokio::test(start_paused = true)]
async fn tunnel_survives_one_failed_recheck_and_is_cut_after_two() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let h = echo_harness(enforcing(guard.gate())).await;
    let mut s = open(&h).await;
    let started = Instant::now();
    guard.answer(Reply::Fail(Code::Unavailable));
    sleep(RECHECK_EVERY + RECHECK_EVERY / 2).await;
    echoes(&mut s).await;
    assert_eq!(closed_after(&mut s, started).await, RECHECK_EVERY * 2);
}

#[tokio::test(start_paused = true)]
async fn intercepted_connection_is_cut_when_the_grant_ends() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    let r = rig_cfg(enforcing(gate.clone())).await;
    let (s, resp) = guest_connect(r.vm, &agent_head(), UP).await;
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    let mut tls = guest_tls(s, &r.proxy_root, UP).await.unwrap();
    assert_eq!(gate.live_tunnels(), 1);
    let started = Instant::now();
    guard.answer(Reply::Say(ASK));
    let mut unread = Vec::new();
    let _ = tls.read_to_end(&mut unread).await;
    assert_eq!(started.elapsed(), RECHECK_EVERY);
    assert_eq!(gate.live_tunnels(), 0);
}

#[tokio::test(start_paused = true)]
async fn closing_the_tunnel_stops_its_recheck() {
    let guard = FakeGuard::new(Reply::Say(ALLOW));
    let gate = guard.gate();
    let h = echo_harness(enforcing(gate.clone())).await;
    let s = open(&h).await;
    assert_eq!(gate.live_tunnels(), 1);
    drop(s);
    sleep(Duration::from_secs(1)).await;
    assert_eq!(gate.live_tunnels(), 0);
    let asked = FakeGuard::count(&guard.checks);
    sleep(RECHECK_EVERY * 3).await;
    assert_eq!(FakeGuard::count(&guard.checks), asked);
}

#[tokio::test(start_paused = true)]
async fn off_and_shadow_never_refuse_and_never_cut() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let guard = FakeGuard::new(Reply::Say(ASK));
        let gate = guard.gate();
        let shadow = guard.clone();
        let h = echo_harness(move |c| {
            c.vm.gate_mode = mode;
            c.vm.gate = Some(gate);
            c.vm.shadow = Some(Arc::new(ShadowChecker::new(shadow)));
        })
        .await;
        let mut s = open(&h).await;
        sleep(RECHECK_EVERY * 4).await;
        echoes(&mut s).await;
        let (nameless, resp) = guest_connect(h.vm, NO_AGENT, UP).await;
        assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
        drop(nameless);
        assert_eq!(FakeGuard::count(&guard.checks), 0);
        assert_eq!(FakeGuard::count(&guard.raises), 0);
    }
}

#[tokio::test]
async fn empty_system_allowlist_warns_only_in_enforce() {
    capture_logs();
    let mut cfg = VmConfig::from_vars(|_| None).unwrap();
    for mode in [GateMode::Off, GateMode::Shadow] {
        cfg.gate_mode = mode;
        warn_if_no_system_hosts(&cfg);
    }
    assert!(!captured().contains(WARNING));
    cfg.gate_mode = GateMode::Enforce;
    cfg.system_allowlist = HostList::parse("deb.debian.org").unwrap();
    warn_if_no_system_hosts(&cfg);
    assert!(!captured().contains(WARNING));
    cfg.system_allowlist = HostList::default();
    warn_if_no_system_hosts(&cfg);
    assert!(captured().contains(WARNING));
}
