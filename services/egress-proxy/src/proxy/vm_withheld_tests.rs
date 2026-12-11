//! #45: a CONNECT to a host with stored secrets, none of which reaches the caller, says why on its
//! `egress.decision` line (`secret_withheld`), and no log line holds a secret value.

use std::sync::Arc;

use tonic::Code;

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, default_reply, rig_with, seen,
    store_pinned_to, through, Rig, UP, V2,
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

/// A rig whose Guard answers `placement` (`attached`: may attached secrets be injected), with
/// `routes` stored for the host.
async fn rig_placed(placement: Result<bool, Code>, attached: bool, routes: Vec<Route>) -> Rig {
    let fake: Arc<FakePlacement> = FakePlacement::new(placement);
    fake.say_attached(attached);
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
async fn root_on_the_shared_vm_is_logged_root_shared_vm() {
    capture_logs();
    let r = rig_placed(Ok(true), false, vec![route(DOCS, &[AGENT])]).await;
    let logs = tunnel_logs(&r, &agent_preamble(AGENT)).await;
    assert_has(connect_line(&logs), "secret_withheld=\"root_shared_vm\"");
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
        NeedsWindow, NoAgentIdentity, NotAttachedToAgent, PlacementUnavailable, RootSharedVm,
        SystemCaller,
    };
    let labels = [
        (SystemCaller, "system_caller"),
        (PlacementUnavailable, "placement_unavailable"),
        (NoAgentIdentity, "no_agent_identity"),
        (RootSharedVm, "root_shared_vm"),
        (NotAttachedToAgent, "secret_not_attached_to_you"),
        (NeedsWindow, "secret_needs_window"),
    ];
    for (reason, label) in labels {
        assert_eq!(reason.as_str(), label);
    }
}
