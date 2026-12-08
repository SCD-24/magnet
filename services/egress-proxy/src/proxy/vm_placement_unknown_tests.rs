//! #900 fail closed: when the Guard cannot answer whether the named agent is placed on the VM, the
//! connection is refused as a Guard outage refuses (`gate_unavailable` in enforce,
//! `dev_gate_unavailable` from the development rules in shadow too), never served as a connection
//! that named no agent. A definite "not placed" drops the agent, and the connection is refused
//! `no_agent_identity` in both modes.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::guard::v1::DevEgressMode;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tonic::Code;

use super::vm_tests::{echo_harness, vm_harness};
use super::ProxyConfig;
use crate::vm::dev_gate_tests::FakeDev;
use crate::vm::gate_tests::{FakeGuard, Reply, AGENT, ALLOW};
use crate::vm::placement::MAX_CHECKS_PER_VM;
use crate::vm::placement_tests::FakePlacement;
use crate::vm::GateMode;

const UP: &str = "up.test";
/// Bound on reading a response head; a test fails rather than hangs.
const HEAD_WAIT: Duration = Duration::from_secs(10);

fn agent_head() -> String {
    agent_head_as(AGENT)
}

fn agent_head_as(agent: &str) -> String {
    format!("MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT {agent}\r\n")
}

fn connect_req() -> String {
    connect_req_as(AGENT)
}

fn connect_req_as(agent: &str) -> String {
    format!(
        "{}CONNECT {UP}:443 HTTP/1.1\r\nHost: {UP}:443\r\n\r\n",
        agent_head_as(agent)
    )
}

/// The `i`th of a set of distinct agent ids.
fn nth_agent(i: usize) -> String {
    format!("01ARZ3NDEKTSV4RRFFQ69G5F{i:02}")
}

fn get_req() -> String {
    format!(
        "{}GET http://{UP}/ HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n",
        agent_head()
    )
}

/// The response head and as much body as arrives with it, read until the head ends and then
/// briefly for a body; an open tunnel is left open.
async fn answer(vm: SocketAddr, request: &str) -> String {
    let mut s = TcpStream::connect(vm).await.unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    let read = async {
        let mut buf = [0u8; 1024];
        while !String::from_utf8_lossy(&got).contains("\r\n\r\n") {
            let n = s.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            got.extend_from_slice(&buf[..n]);
        }
        if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_millis(200), s.read(&mut buf)).await
        {
            got.extend_from_slice(&buf[..n]);
        }
    };
    tokio::time::timeout(HEAD_WAIT, read)
        .await
        .expect("no response head");
    String::from_utf8_lossy(&got).into_owned()
}

fn assert_refused(text: &str, reason: &str) {
    assert!(text.starts_with("HTTP/1.1 403"), "{reason}: {text}");
    let body = format!(r#"{{"reason":"{reason}"}}"#);
    assert!(text.contains(&body), "{reason}: {text}");
}

/// The binary's wiring in `mode`: a development gate whose Guard answers `none` for every host
/// (so any refusal below comes from the placement answer), an enforcing gate that allows when
/// `mode` is enforce, and `placement`.
fn wired(mode: GateMode, placement: &Arc<FakePlacement>) -> impl FnOnce(&mut ProxyConfig) {
    let dev = FakeDev::new(Ok(DevEgressMode::None));
    let gate = placement.gate();
    move |c| {
        c.vm.gate_mode = mode;
        if mode == GateMode::Enforce {
            c.vm.gate = Some(FakeGuard::new(Reply::Say(ALLOW)).gate());
        }
        c.vm.attach_dev_gate(Arc::new(dev.gate()));
        c.vm.attach_placement(gate);
    }
}

#[tokio::test]
async fn in_shadow_a_guard_that_cannot_answer_fails_the_dev_rules_closed() {
    for code in [Code::Unavailable, Code::PermissionDenied, Code::Internal] {
        let fake = FakePlacement::new(Err(code));
        let h = echo_harness(wired(GateMode::Shadow, &fake)).await;
        assert_refused(&answer(h.vm, &connect_req()).await, "dev_gate_unavailable");
        assert_refused(&answer(h.vm, &get_req()).await, "dev_gate_unavailable");
    }
}

#[tokio::test]
async fn in_enforce_a_guard_that_cannot_answer_is_gate_unavailable_not_no_agent_identity() {
    for code in [Code::Unavailable, Code::PermissionDenied, Code::Internal] {
        let fake = FakePlacement::new(Err(code));
        let h = echo_harness(wired(GateMode::Enforce, &fake)).await;
        assert_refused(&answer(h.vm, &connect_req()).await, "gate_unavailable");
        assert_refused(&answer(h.vm, &get_req()).await, "gate_unavailable");
    }
}

#[tokio::test]
async fn a_guard_answering_not_placed_is_refused_no_agent_identity_in_both_modes() {
    for mode in [GateMode::Shadow, GateMode::Enforce] {
        let fake = FakePlacement::new(Ok(false));
        let h = echo_harness(wired(mode, &fake)).await;
        assert_refused(&answer(h.vm, &connect_req()).await, "no_agent_identity");
        assert_refused(&answer(h.vm, &get_req()).await, "no_agent_identity");
    }
}

/// A plain GET of `head`'s connection to the upstream.
fn plain_get(head: &str) -> String {
    format!("{head}GET http://{UP}/ HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n")
}

#[tokio::test]
async fn in_shadow_a_plain_request_without_an_agent_is_refused_no_agent_identity() {
    let fake = FakePlacement::new(Ok(true));
    let h = vm_harness(wired(GateMode::Shadow, &fake)).await;
    let no_agent = plain_get("MAGNET-VM 2 VM01 u1\r\n");
    assert_refused(&answer(h.vm, &no_agent).await, "no_agent_identity");
    assert!(h.log.lock().unwrap().is_empty(), "nothing reached upstream");
}

#[tokio::test]
async fn a_plain_request_of_system_or_a_placed_agent_or_with_the_gate_off_is_served() {
    let fake = FakePlacement::new(Ok(true));
    let h = vm_harness(wired(GateMode::Shadow, &fake)).await;
    let system = plain_get("MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT system\r\n");
    for req in [system, plain_get(&agent_head())] {
        let text = answer(h.vm, &req).await;
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
    }
    let off = vm_harness(|_| {}).await;
    let text = answer(off.vm, &plain_get("MAGNET-VM 2 VM01 u1\r\n")).await;
    assert!(text.starts_with("HTTP/1.1 200"), "{text}");
}

#[tokio::test]
async fn a_placed_agent_passes_both_modes_with_these_gates() {
    for mode in [GateMode::Shadow, GateMode::Enforce] {
        let fake = FakePlacement::new(Ok(true));
        let h = echo_harness(wired(mode, &fake)).await;
        let text = answer(h.vm, &connect_req()).await;
        assert!(text.starts_with("HTTP/1.1 200"), "{mode:?}: {text}");
    }
}

/// A package manager opening many sockets at once for one agent: they share one placement check,
/// so none is refused for want of a slot of the VM's share.
#[tokio::test]
async fn a_burst_of_one_agents_connections_shares_one_check_and_is_served() {
    let fake = FakePlacement::new(Ok(true));
    *fake.delay.lock().unwrap() = Duration::from_millis(300);
    let h = echo_harness(wired(GateMode::Shadow, &fake)).await;
    let vm = h.vm;
    let burst: Vec<_> = (0..2 * MAX_CHECKS_PER_VM)
        .map(|_| tokio::spawn(async move { answer(vm, &connect_req()).await }))
        .collect();
    for h in burst {
        let text = h.await.unwrap();
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
    }
    assert_eq!(fake.calls(), 1, "one Guard question for the burst");
}

/// #903: a guest naming more distinct agents at once than the VM's share of placement checks
/// leaves the extra ones without an answer. They must be refused, not served without the
/// development rules. (Connections naming the same agent share a check and take one slot.)
#[tokio::test]
async fn connections_past_the_vms_share_of_checks_are_refused_not_ungoverned() {
    let fake = FakePlacement::new(Ok(true));
    *fake.hang.lock().unwrap() = true;
    let h = echo_harness(wired(GateMode::Shadow, &fake)).await;
    let vm = h.vm;
    let held: Vec<_> = (0..MAX_CHECKS_PER_VM)
        .map(|i| tokio::spawn(async move { answer(vm, &connect_req_as(&nth_agent(i))).await }))
        .collect();
    let deadline = tokio::time::Instant::now() + HEAD_WAIT;
    while fake.calls() < MAX_CHECKS_PER_VM {
        assert!(
            tokio::time::Instant::now() < deadline,
            "checks never started"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let extra = connect_req_as(&nth_agent(MAX_CHECKS_PER_VM));
    assert_refused(&answer(vm, &extra).await, "dev_gate_unavailable");
    assert_eq!(
        fake.calls(),
        MAX_CHECKS_PER_VM,
        "the extra one never reached the Guard"
    );
    for h in held {
        assert_refused(&h.await.unwrap(), "dev_gate_unavailable");
    }
}
