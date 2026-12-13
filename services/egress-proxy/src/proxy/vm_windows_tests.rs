//! #45 P7, W6a: an open secret window lets a placed agent on a shared VM (calm or with root) use a secret attached
//! to it. Asked per request, after placement, for the connection's VM; fail closed; uncached.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_rustls::client::TlsStream;
use tonic::Code;

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, connect, default_reply, rig_with, seen,
    store_pinned_to, through, tls_over, Rig, UP, V2,
};
use crate::proxy::vm_tests::{capture_logs, captured};
use crate::vm::gate_tests::AGENT;
use crate::vm::route_select::Route;
use crate::vm::windows_tests::{self, Rig as Fakes};
use crate::vm::GateMode;

const DOCS: &str = "user.docs";
const OTHER_AGENT: &str = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
/// Values the stores of these tests hold: none may reach any log line.
const SECRET_PARTS: [&str; 3] = ["fake-user.docs", "fake-user.other", "fake-secret-value"];

fn route(handle: &str, agents: &[&str]) -> Route {
    Route {
        handle: handle.into(),
        prefixes: Vec::new(),
        agents: agents.iter().map(|a| (*a).to_owned()).collect(),
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    }
}

/// A route whose secret is "ask me each time" (#45, infosec G1).
fn asking(handle: &str, agents: &[&str]) -> Route {
    Route {
        ask_each_time: true,
        ..route(handle, agents)
    }
}

fn agent_preamble() -> String {
    format!("{V2}MAGNET-AGENT {AGENT}\r\n")
}

fn get() -> String {
    format!("GET / HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n")
}

fn handles(list: &[&str]) -> Vec<String> {
    list.iter().map(|h| (*h).to_owned()).collect()
}

/// A rig in `mode` whose Guard places the agent (attached secrets withheld: the shared VM, calm: root is not on)
/// and answers `open` for its windows, with `routes` stored for the host.
async fn rig_windows(
    mode: GateMode,
    open: Result<Vec<String>, Code>,
    routes: Vec<Route>,
) -> (Rig, Fakes) {
    let fakes = windows_tests::rig(Ok(true), open);
    let (gate, windows) = (fakes.gate.clone(), fakes.secret_windows.clone());
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    let r = rig_with(default_reply(), store, move |c| {
        c.vm.gate_mode = mode;
        c.vm.attach_placement(gate);
        c.vm.attach_windows(windows);
    })
    .await;
    (r, fakes)
}

/// The CONNECT's decision line out of `logs`; there is exactly one.
fn connect_line(logs: &str) -> &str {
    let is_line = |l: &&str| l.contains("egress.decision") && l.contains("method=CONNECT");
    let lines: Vec<&str> = logs.lines().filter(is_line).collect();
    assert_eq!(lines.len(), 1, "{logs}");
    lines[0]
}

/// The VM id every windows question named: the one the host relay wrote.
fn vms_asked(f: &Fakes) -> Vec<String> {
    let asked = f.windows.asked.lock().unwrap();
    asked.iter().map(|(_, _, vm)| vm.clone()).collect()
}

#[tokio::test]
async fn an_open_window_injects_the_agents_secret_on_a_calm_shared_vm() {
    capture_logs();
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    let text = through(r.vm, &agent_preamble(), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
    assert!(vms_asked(&f).iter().all(|vm| vm == "VM01"));
    let order = f.order.lock().unwrap().clone();
    assert_eq!(order.first().copied(), Some("placement"), "{order:?}");
    assert_lacks(&captured(), &SECRET_PARTS);
}

#[tokio::test]
async fn no_open_window_on_a_calm_shared_vm_leaves_the_host_an_opaque_tunnel() {
    capture_logs();
    let (r, _) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    assert_opaque(&r, &agent_preamble()).await;
    let logs = captured();
    assert_has(
        connect_line(&logs),
        "secret_withheld=\"secret_needs_window\"",
    );
    assert_lacks(&logs, &SECRET_PARTS);
}

#[tokio::test]
async fn a_window_for_another_handle_injects_nothing() {
    let (r, _) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&["user.other"])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    assert_opaque(&r, &agent_preamble()).await;
    assert_lacks(&seen(&r.log).concat(), &SECRET_PARTS);
}

#[tokio::test]
async fn a_route_not_listing_the_agent_is_never_windowed_nor_asked_about() {
    let routes = vec![route(DOCS, &[OTHER_AGENT])];
    let (r, f) = rig_windows(GateMode::Shadow, Ok(handles(&[DOCS])), routes).await;
    assert_opaque(&r, &agent_preamble()).await;
    assert_lacks(&seen(&r.log).concat(), &SECRET_PARTS);
    assert_eq!(f.windows.calls(), 0);
}

/// The CONNECT of a windows lookup that failed is refused, never tunnelled and never intercepted.
async fn assert_connect_refused(r: &Rig, text_part: &str) {
    let (mut s, head) = connect(r.vm, &agent_preamble()).await;
    assert_status(&head, 503);
    let mut body = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(2), s.read_to_end(&mut body)).await;
    let text = format!("{head}{}", String::from_utf8_lossy(&body));
    assert_has(&text, text_part);
    assert_lacks(&text, &SECRET_PARTS);
    assert!(seen(&r.log).is_empty(), "nothing reached upstream");
}

#[tokio::test]
async fn a_guard_error_on_windows_refuses_the_connect_and_logs_no_secret() {
    capture_logs();
    for code in [Code::Unavailable, Code::NotFound, Code::Internal] {
        let (r, f) = rig_windows(GateMode::Shadow, Err(code), vec![route(DOCS, &[AGENT])]).await;
        assert_connect_refused(&r, "secret_window_unavailable").await;
        assert_eq!(f.windows.calls(), 1, "{code:?}");
    }
    let logs = captured();
    assert_has(&logs, "egress.secret_windows_unavailable");
    assert_lacks(&logs, &SECRET_PARTS);
    assert_lacks(&logs, &[DOCS]);
}

#[tokio::test]
async fn a_windows_timeout_refuses_the_connect() {
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    *f.windows.hang.lock().unwrap() = true;
    assert_connect_refused(&r, "secret_window_unavailable").await;
}

/// Sends one keep-alive request and returns what reached upstream for it.
async fn keep_alive(tls: &mut TlsStream<tokio::net::TcpStream>, r: &Rig) -> String {
    let req = format!("GET / HTTP/1.1\r\nHost: {UP}\r\n\r\n");
    tls.write_all(req.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    while !got.ends_with(b"\r\n\r\nok") {
        let mut buf = [0u8; 512];
        let n = tls.read(&mut buf).await.unwrap();
        assert!(n > 0, "connection closed early: {got:?}");
        got.extend_from_slice(&buf[..n]);
    }
    seen(&r.log).last().unwrap().clone()
}

#[tokio::test]
async fn a_window_closed_while_the_connection_is_open_stops_injection_on_the_next_request() {
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    let (s, head) = connect(r.vm, &agent_preamble()).await;
    assert_status(&head, 200);
    let at_connect = f.windows.calls();
    assert_eq!(at_connect, 1, "the CONNECT asks once");
    let mut tls = tls_over(s, &r.proxy_root).await;
    assert_has(
        &keep_alive(&mut tls, &r).await,
        "authorization: bearer fake-user.docs",
    );
    f.windows.say(Ok(handles(&[])));
    assert_lacks(&keep_alive(&mut tls, &r).await, &["fake-user.docs"]);
    assert_eq!(
        f.windows.calls(),
        at_connect + 2,
        "one list call per request"
    );
}

#[tokio::test]
async fn an_agent_with_attached_secrets_never_asks_about_windows() {
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    f.placement.say_attached(true);
    let text = through(r.vm, &agent_preamble(), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
    assert_eq!(f.windows.calls(), 0);
}

#[tokio::test]
async fn gate_mode_off_attaches_no_windows_and_asks_nothing() {
    let (r, f) = rig_windows(
        GateMode::Off,
        Ok(handles(&[DOCS])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    // Off keeps no placement check either: the named agent stands, as without windows.
    let text = through(r.vm, &agent_preamble(), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    assert_eq!(f.windows.calls(), 0);
    assert_eq!(f.placement.calls(), 0);
    let mut c = crate::vm::VmConfig::from_vars(|_| None).unwrap();
    c.attach_windows(f.secret_windows.clone());
    assert!(c.windows.is_none());
}

#[tokio::test]
async fn a_windows_failure_on_an_open_connection_refuses_that_request_and_sends_nothing() {
    capture_logs();
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    let (s, head) = connect(r.vm, &agent_preamble()).await;
    assert_status(&head, 200);
    let mut tls = tls_over(s, &r.proxy_root).await;
    assert_has(&keep_alive(&mut tls, &r).await, "bearer fake-user.docs");
    let sent = seen(&r.log).len();
    f.windows.say(Err(Code::Unavailable));
    let req =
        format!("GET / HTTP/1.1\r\nHost: {UP}\r\nAuthorization: Bearer client-supplied\r\n\r\n");
    tls.write_all(req.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    let mut buf = [0u8; 1024];
    while !String::from_utf8_lossy(&got).contains("secret_window_unavailable") {
        let n = tls.read(&mut buf).await.unwrap();
        assert!(n > 0, "closed early: {}", String::from_utf8_lossy(&got));
        got.extend_from_slice(&buf[..n]);
    }
    assert_status(&String::from_utf8_lossy(&got), 503);
    assert_eq!(
        seen(&r.log).len(),
        sent,
        "not sent, with or without the secret"
    );
    assert_lacks(&captured(), &SECRET_PARTS);
}

#[tokio::test]
async fn a_request_refused_for_size_costs_no_windows_call() {
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![route(DOCS, &[AGENT])],
    )
    .await;
    let (s, head) = connect(r.vm, &agent_preamble()).await;
    assert_status(&head, 200);
    let at_connect = f.windows.calls();
    let mut tls = tls_over(s, &r.proxy_root).await;
    let big = u64::MAX / 2;
    let req = format!(
        "POST / HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\nContent-Length: {big}\r\n\r\n"
    );
    tls.write_all(req.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    tls.read_to_end(&mut got).await.ok();
    assert_status(&String::from_utf8_lossy(&got), 413);
    assert_eq!(
        f.windows.calls(),
        at_connect,
        "refused before windows were asked"
    );
}

// ---- "ask me each time" on the proxy path (#45, infosec G1) ----

/// The G1 exploit: the secret is attached to the agent on its own VM (`attached_secrets` true), it is
/// flagged, and no window is open. Nothing is injected; the host is an opaque tunnel with the
/// reason logged, and the Guard was asked about windows.
#[tokio::test]
async fn a_flagged_attached_secret_is_not_injected_on_an_unshared_vm_without_a_window() {
    capture_logs();
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[])),
        vec![asking(DOCS, &[AGENT])],
    )
    .await;
    f.placement.say_attached(true);
    assert_opaque(&r, &agent_preamble()).await;
    let logs = captured();
    assert_has(
        connect_line(&logs),
        "secret_withheld=\"secret_needs_window\"",
    );
    assert_lacks(&logs, &SECRET_PARTS);
    assert_eq!(f.windows.calls(), 1, "a flagged candidate asks the Guard");
}

#[tokio::test]
async fn a_flagged_all_agents_secret_is_not_injected_without_a_window_on_either_kind_of_vm() {
    for attached in [true, false] {
        let (r, f) = rig_windows(GateMode::Shadow, Ok(handles(&[])), vec![asking(DOCS, &[])]).await;
        f.placement.say_attached(attached);
        assert_opaque(&r, &agent_preamble()).await;
        assert_eq!(f.windows.calls(), 1, "attached={attached}");
    }
}

#[tokio::test]
async fn a_flagged_attached_secret_is_injected_while_its_window_is_open_on_an_unshared_vm() {
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![asking(DOCS, &[AGENT])],
    )
    .await;
    f.placement.say_attached(true);
    let text = through(r.vm, &agent_preamble(), &r.proxy_root, &get()).await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
}

#[tokio::test]
async fn a_flagged_all_agents_secret_is_injected_while_its_window_is_open() {
    for attached in [true, false] {
        let (r, f) = rig_windows(
            GateMode::Shadow,
            Ok(handles(&[DOCS])),
            vec![asking(DOCS, &[])],
        )
        .await;
        f.placement.say_attached(attached);
        let text = through(r.vm, &agent_preamble(), &r.proxy_root, &get()).await;
        assert_status(&text, 200);
        assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
    }
}

/// The window closes while the connection is open: the very next request carries no secret, also
/// on a VM where attached secrets are allowed (the plain path used to inject it).
#[tokio::test]
async fn a_flagged_secret_stops_at_the_next_request_when_its_window_closes() {
    let (r, f) = rig_windows(
        GateMode::Shadow,
        Ok(handles(&[DOCS])),
        vec![asking(DOCS, &[AGENT])],
    )
    .await;
    f.placement.say_attached(true);
    let (s, head) = connect(r.vm, &agent_preamble()).await;
    assert_status(&head, 200);
    let mut tls = tls_over(s, &r.proxy_root).await;
    assert_has(
        &keep_alive(&mut tls, &r).await,
        "authorization: bearer fake-user.docs",
    );
    f.windows.say(Ok(handles(&[])));
    assert_lacks(&keep_alive(&mut tls, &r).await, &["fake-user.docs"]);
}

#[tokio::test]
async fn a_windows_failure_for_a_flagged_secret_refuses_the_connect_whatever_the_vm_allows() {
    for attached in [true, false] {
        let (r, f) = rig_windows(
            GateMode::Shadow,
            Err(Code::Unavailable),
            vec![asking(DOCS, &[AGENT])],
        )
        .await;
        f.placement.say_attached(attached);
        assert_connect_refused(&r, "secret_window_unavailable").await;
    }
}

#[tokio::test]
async fn a_window_for_another_secret_does_not_release_a_flagged_one() {
    let routes = vec![asking(DOCS, &[AGENT]), route("user.other", &[OTHER_AGENT])];
    let (r, f) = rig_windows(GateMode::Shadow, Ok(handles(&["user.other"])), routes).await;
    f.placement.say_attached(true);
    assert_opaque(&r, &agent_preamble()).await;
    assert_lacks(&seen(&r.log).concat(), &SECRET_PARTS);
}

/// An unflagged secret keeps its behaviour: no windows call on a VM that allows attached secrets, and
/// an all-agents unflagged route needs no window anywhere.
#[tokio::test]
async fn unflagged_secrets_never_ask_about_windows_when_attached_secrets_are_allowed() {
    for agents in [&[AGENT][..], &[][..]] {
        let (r, f) = rig_windows(
            GateMode::Shadow,
            Ok(handles(&[])),
            vec![route(DOCS, agents)],
        )
        .await;
        f.placement.say_attached(true);
        let text = through(r.vm, &agent_preamble(), &r.proxy_root, &get()).await;
        assert_status(&text, 200);
        assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
        assert_eq!(f.windows.calls(), 0);
    }
}
