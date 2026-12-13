//! #45, #24: a CONNECT to a host with stored secrets, none of which reaches the caller, says why on its
//! `egress.decision` line (`secret_withheld`), and no log line holds a secret value.

use std::sync::Arc;

use tonic::Code;

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, connect, default_reply, rig_with, seen,
    store_pinned_to, through, tls_over, Rig, UP, V2,
};
use crate::proxy::vm_tests::{capture_logs, captured};
use crate::vm::gate_tests::AGENT;
use crate::vm::placement_tests::FakePlacement;
use crate::vm::route_select::Route;
use crate::vm::GateMode;

const DOCS: &str = "user.docs";
const ALL: &str = "user.all";
const OTHER_AGENT: &str = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
/// Values the stores of these tests hold: none may reach any log line.
const SECRET_PARTS: [&str; 3] = ["fake-user.docs", "fake-user.all", "fake-secret-value"];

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

fn agent_preamble(agent: &str) -> String {
    format!("{V2}MAGNET-AGENT {agent}\r\n")
}

/// A rig whose Guard answers `placement` (`attached`: may attached secrets be injected; false is the
/// shared VM, root or not), with `routes` stored for the host.
async fn rig_placed(placement: Result<bool, Code>, attached: bool, routes: Vec<Route>) -> Rig {
    rig_rooted(placement, (attached, false), routes).await
}

/// [`rig_placed`] where the Guard also says whether root can act as a sibling on the shared VM.
async fn rig_rooted(
    placement: Result<bool, Code>,
    (attached, root): (bool, bool),
    routes: Vec<Route>,
) -> Rig {
    let fake: Arc<FakePlacement> = FakePlacement::new(placement);
    fake.say_attached(attached);
    fake.say_shared_root(root);
    let gate = fake.gate();
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    rig_with(default_reply(), store, move |c| {
        c.vm.gate_mode = GateMode::Shadow;
        c.vm.attach_placement(gate);
    })
    .await
}

/// The CONNECT's decision line out of `logs`; there is exactly one.
fn connect_line(logs: &str) -> &str {
    let is_line = |l: &&str| l.contains("egress.decision") && l.contains("method=CONNECT");
    let lines: Vec<&str> = logs.lines().filter(is_line).collect();
    assert_eq!(lines.len(), 1, "{logs}");
    lines[0]
}

/// Opens an opaque tunnel for `preamble` and returns the logs captured on this thread.
async fn tunnel_logs(r: &Rig, preamble: &str) -> String {
    assert_opaque(r, preamble).await;
    let logs = captured();
    assert_lacks(&logs, &SECRET_PARTS);
    logs
}

#[tokio::test]
async fn an_agent_missing_from_every_list_is_logged_as_secret_not_attached_to_you() {
    capture_logs();
    let r = rig_placed(Ok(true), true, vec![route(DOCS, &[OTHER_AGENT])]).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    let line = connect_line(&logs);
    assert_has(line, "secret_withheld=\"secret_not_attached_to_you\"");
    assert_has(line, "decision=\"allow\"");
    assert_has(line, format!("agent_id=\"{AGENT}\""));
    assert_lacks(line, &[DOCS, OTHER_AGENT]);
}

#[tokio::test]
async fn a_ticked_secret_on_a_calm_shared_vm_needs_a_window_and_says_no_root() {
    capture_logs();
    let r = rig_rooted(Ok(true), (false, false), vec![route(DOCS, &[AGENT])]).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    let line = connect_line(&logs);
    assert_has(line, "secret_withheld=\"secret_needs_window\"");
    assert_has(line, "root_shared_vm=false");
}

#[tokio::test]
async fn root_on_the_shared_vm_adds_the_root_field_and_changes_no_reason() {
    capture_logs();
    let r = rig_rooted(Ok(true), (false, true), vec![route(DOCS, &[AGENT])]).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    let line = connect_line(&logs);
    assert_has(line, "secret_withheld=\"secret_needs_window\"");
    assert_has(line, "root_shared_vm=true");
    assert_lacks(line, &["secret_withheld=\"root_shared_vm\""]);
}

#[tokio::test]
async fn the_withheld_label_root_shared_vm_is_gone() {
    use crate::decision::SecretWithheld::{
        AttachedRecheckDenied, NeedsWindow, NoAgentIdentity, NotAttachedToAgent,
        PlacementUnavailable, SystemCaller,
    };
    for reason in [
        SystemCaller,
        PlacementUnavailable,
        NoAgentIdentity,
        NotAttachedToAgent,
        NeedsWindow,
        AttachedRecheckDenied,
    ] {
        assert_ne!(reason.as_str(), "root_shared_vm");
    }
}

#[tokio::test]
async fn a_connection_without_an_agent_is_logged_no_agent_identity() {
    capture_logs();
    let r = rig_placed(Ok(true), true, vec![route(DOCS, &[AGENT])]).await;
    let logs = tunnel_logs(&r, V2).await;
    assert_has(connect_line(&logs), "secret_withheld=\"no_agent_identity\"");
}

#[tokio::test]
async fn an_agent_the_guard_does_not_place_is_logged_no_agent_identity() {
    capture_logs();
    let r = rig_placed(Ok(false), true, vec![route(DOCS, &[AGENT])]).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    assert_has(connect_line(&logs), "secret_withheld=\"no_agent_identity\"");
}

#[tokio::test]
async fn a_guard_that_cannot_answer_is_logged_placement_unavailable() {
    capture_logs();
    let r = rig_placed(Err(Code::Unavailable), true, vec![route(DOCS, &[AGENT])]).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    assert_has(
        connect_line(&logs),
        "secret_withheld=\"placement_unavailable\"",
    );
}

#[tokio::test]
async fn system_traffic_is_logged_system_caller() {
    capture_logs();
    let r = rig_placed(
        Ok(true),
        true,
        vec![route(DOCS, &[AGENT]), route(ALL, &[AGENT])],
    )
    .await;
    let system = format!("{V2}MAGNET-AGENT system\r\n");
    let logs = tunnel_logs(&r, &system).await;
    assert_has(connect_line(&logs), "secret_withheld=\"system_caller\"");
}

#[tokio::test]
async fn a_host_without_stored_secrets_logs_no_reason() {
    capture_logs();
    let r = rig_placed(Ok(true), true, Vec::new()).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    assert_has(connect_line(&logs), "secret_withheld=\"\"");
}

/// A request through an intercepted connection that carries the stored secret.
async fn injected(routes: Vec<Route>) -> String {
    capture_logs();
    let r = rig_placed(Ok(true), true, routes).await;
    let get = format!("GET / HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n");
    let text = through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get).await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.");
    let logs = captured();
    assert_lacks(&logs, &SECRET_PARTS);
    logs
}

#[tokio::test]
async fn an_attached_secret_is_injected_and_logs_no_reason() {
    let logs = injected(vec![route(DOCS, &[AGENT])]).await;
    assert_has(connect_line(&logs), "secret_withheld=\"\"");
}

#[tokio::test]
async fn an_all_agents_secret_is_injected_and_logs_no_reason() {
    let logs = injected(vec![route(ALL, &[])]).await;
    assert_has(connect_line(&logs), "secret_withheld=\"\"");
}

#[tokio::test]
async fn every_reason_is_a_fixed_label_never_a_handle_or_value() {
    use crate::decision::SecretWithheld::{
        AttachedRecheckDenied, NeedsWindow, NoAgentIdentity, NotAttachedToAgent,
        PlacementUnavailable, SystemCaller,
    };
    let labels = [
        (SystemCaller, "system_caller"),
        (PlacementUnavailable, "placement_unavailable"),
        (NoAgentIdentity, "no_agent_identity"),
        (NotAttachedToAgent, "secret_not_attached_to_you"),
        (NeedsWindow, "secret_needs_window"),
        (AttachedRecheckDenied, "attached_recheck_denied"),
    ];
    for (reason, label) in labels {
        assert_eq!(reason.as_str(), label);
    }
}

/// The decision lines of the requests (not the CONNECT) of an intercepted connection.
fn request_lines(logs: &str) -> Vec<&str> {
    let is_request = |l: &&str| l.contains("egress.decision") && l.contains("method=GET");
    logs.lines().filter(is_request).collect()
}

/// One keep-alive request on `tls`; returns once the whole `ok` reply is read.
async fn keep_alive_get(tls: &mut tokio_rustls::client::TlsStream<tokio::net::TcpStream>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let get = format!("GET / HTTP/1.1\r\nHost: {UP}\r\n\r\n");
    tls.write_all(get.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    while !got.ends_with(b"\r\n\r\nok") {
        let mut buf = [0u8; 512];
        let n = tls.read(&mut buf).await.unwrap();
        assert!(n > 0, "connection closed early: {got:?}");
        got.extend_from_slice(&buf[..n]);
    }
}

#[tokio::test]
async fn the_request_served_by_an_all_agents_secret_says_the_attached_one_needs_a_window() {
    capture_logs();
    let routes = vec![route(DOCS, &[AGENT]), route(ALL, &[])];
    let r = rig_rooted(Ok(true), (false, true), routes).await;
    let get = format!("GET / HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n");
    let text = through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get).await;
    assert_status(&text, 200);
    let up = &seen(&r.log)[0];
    assert_has(up, "authorization: bearer fake-user.all");
    assert_lacks(up, &["fake-user.docs"]);
    let logs = captured();
    assert_lacks(&logs, &SECRET_PARTS);
    let lines = request_lines(&logs);
    assert_eq!(lines.len(), 1, "{logs}");
    assert_has(lines[0], "secret_withheld=\"secret_needs_window\"");
    assert_has(lines[0], "root_shared_vm=true");
    assert_has(lines[0], "cred=\"user.all\"");
    assert_has(lines[0], format!("agent_id=\"{AGENT}\""));
    assert_lacks(lines[0], &[DOCS]);
}

#[tokio::test]
async fn a_request_no_attached_secret_could_serve_logs_no_reason_even_under_root() {
    capture_logs();
    let r = rig_placed(Ok(true), false, vec![route(ALL, &[])]).await;
    let get = format!("GET / HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n\r\n");
    assert_status(
        &through(r.vm, &agent_preamble(AGENT), &r.proxy_root, &get).await,
        200,
    );
    let logs = captured();
    assert_lacks(&logs, &SECRET_PARTS);
    let lines = request_lines(&logs);
    assert_eq!(lines.len(), 1, "{logs}");
    assert_has(lines[0], "secret_withheld=\"\"");
}

#[tokio::test]
async fn root_turned_on_mid_connection_is_logged_on_the_next_request_only() {
    capture_logs();
    let routes = vec![route(DOCS, &[AGENT]), route(ALL, &[])];
    let fake: Arc<FakePlacement> = FakePlacement::new(Ok(true));
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    let placement = fake.gate();
    let r = rig_with(default_reply(), store, move |c| {
        c.vm.gate_mode = GateMode::Shadow;
        c.vm.attach_placement(placement);
    })
    .await;
    let (s, head) = connect(r.vm, &agent_preamble(AGENT)).await;
    assert_status(&head, 200);
    let mut tls = tls_over(s, &r.proxy_root).await;
    keep_alive_get(&mut tls).await;
    fake.say_attached(false);
    tokio::time::sleep(crate::vm::placement::ATTACHED_TTL + std::time::Duration::from_millis(100))
        .await;
    keep_alive_get(&mut tls).await;
    let logs = captured();
    assert_lacks(&logs, &SECRET_PARTS);
    let lines = request_lines(&logs);
    assert_eq!(lines.len(), 2, "{logs}");
    assert_has(lines[0], "cred=\"user.docs\"");
    assert_has(lines[0], "secret_withheld=\"\"");
    assert_has(lines[1], "cred=\"user.all\"");
    assert_has(lines[1], "secret_withheld=\"attached_recheck_denied\"");
}
