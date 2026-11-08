//! What the gate switches lift and keep on a proposal, through the public handlers (DB-gated on
//! `DATABASE_URL`). The pure stage logic is in `eval/switches.rs`.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::gate::{assert_allow, assert_gate_ask, shape, Fixture, CONNECTOR_HOST, TOKEN};
use common::{lazy_store, new_id, Harness};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, GrantMode, JudgeVerdict, Outcome, ReportEgressGateModeRequest,
};
use policy_guard::api::report_gate_mode::{GateReport, REPORT_FRESH_FOR};
use policy_guard::api::{load_gate_switches, try_load_gate_switches, Deps, Guard};
use policy_guard::config::GateMode;
use policy_guard::eval::switches::{
    GateSwitches, REASON_AGENT_OVERRIDE_LIFTED, REASON_AGENT_SKIP_ALL_LIFTED,
    REASON_SKIP_ALL_LIFTED,
};
use policy_guard::eval::REASON_AGENT_SKIP_ALL_TAINT_LIFTED;
use policy_guard::store::Store;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use sqlx::postgres::PgPoolOptions;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Endpoint, Server};
use tonic::{Code, Status};

fn assert_answer(out: &ActionOutcome, outcome: Outcome, stage: &str, reason: &str) {
    assert_eq!(out.outcome(), outcome, "{out:?}");
    assert_eq!((out.stage.as_str(), out.reason.as_str()), (stage, reason));
}

fn assert_lifted(out: &ActionOutcome, reason: &str) {
    assert_allow(out);
    assert_eq!(out.reason, reason, "{out:?}");
    assert_eq!(out.approval_id, "");
}

async fn enforce() -> Option<Fixture> {
    Fixture::new(GateMode::Enforce).await
}

/// A store on a closed pool: any query fails at once.
async fn closed_store() -> Store {
    let pool = PgPoolOptions::new()
        .connect_lazy("postgres://unused@127.0.0.1:1/none")
        .unwrap();
    pool.close().await;
    Store::from_pool(pool)
}

#[tokio::test]
async fn the_override_lifts_the_gate_for_that_agent_with_an_audited_reason() {
    let Some(f) = enforce().await else {
        return;
    };
    assert_gate_ask(&f.propose(f.seed.request()).await);
    f.override_on().await;
    let out = f.propose(f.seed.request()).await;
    assert_lifted(&out, REASON_AGENT_OVERRIDE_LIFTED);
    assert_eq!(f.h.dispatches(), 1);
    assert_eq!(f.judge_calls(), 1, "the judge still runs");
    let row = f.decision_row(&out.decision_id).await;
    assert_eq!(row.0, "allow");
    assert_eq!(row.2, REASON_AGENT_OVERRIDE_LIFTED);
    let event = f.decision_event_reason(&out.decision_id).await;
    assert_eq!(event, REASON_AGENT_OVERRIDE_LIFTED);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_override_does_not_reach_a_sibling_agent() {
    let Some(f) = enforce().await else {
        return;
    };
    let sibling = f.seed.sibling().await;
    f.override_on().await;
    assert_gate_ask(&f.propose(sibling.request()).await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_override_keeps_a_judge_ask_and_a_rule_ask() {
    let Some(f) = enforce().await else {
        return;
    };
    f.override_on().await;
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Ask);
    let judged = f.propose(f.seed.request()).await;
    assert_answer(&judged, Outcome::Ask, "judge", "judge_ask");
    f.seed.add_rule("ask", false).await;
    let ruled = f.propose(f.seed.request()).await;
    assert_answer(&ruled, Outcome::Ask, "user_rules", "rule_ask");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn skip_all_lifts_the_gate_a_rule_ask_and_a_judge_ask_with_an_audited_reason() {
    let Some(f) = enforce().await else {
        return;
    };
    f.skip_all_on().await;
    let gated = f.propose(f.seed.request()).await;
    assert_lifted(&gated, REASON_SKIP_ALL_LIFTED);
    f.allowlist(CONNECTOR_HOST).await;
    f.seed.add_rule("ask", false).await;
    let ruled = f.propose(f.seed.request()).await;
    assert_lifted(&ruled, REASON_SKIP_ALL_LIFTED);
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Ask);
    let judged = f.propose(f.seed.request()).await;
    assert_lifted(&judged, REASON_SKIP_ALL_LIFTED);
    for out in [&gated, &ruled, &judged] {
        let row = f.decision_row(&out.decision_id).await;
        assert_eq!(row.2, REASON_SKIP_ALL_LIFTED);
        let event = f.decision_event_reason(&out.decision_id).await;
        assert_eq!(event, REASON_SKIP_ALL_LIFTED);
    }
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_switch_that_lifted_nothing_leaves_the_reason_alone() {
    let Some(f) = enforce().await else {
        return;
    };
    f.allowlist(CONNECTOR_HOST).await;
    f.skip_all_on().await;
    let out = f.propose(f.seed.request()).await;
    assert_answer(&out, Outcome::Allow, "grant", "grant_allow");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn skip_all_applies_to_every_agent_of_the_user() {
    let Some(f) = enforce().await else {
        return;
    };
    let sibling = f.seed.sibling().await;
    f.skip_all_on().await;
    assert_lifted(&f.propose(sibling.request()).await, REASON_SKIP_ALL_LIFTED);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn skip_all_lets_a_desktop_start_through_but_install_packages_still_asks_both_audited() {
    let Some(f) = enforce().await else {
        return;
    };
    let desktop = || untainted(computer_call(&f, START_PROGRAM, DESKTOP_ARGS));
    let off = f.propose(desktop()).await;
    assert_answer(&off, Outcome::Ask, "always_ask", "always_ask_builtin");
    f.skip_all_on().await;
    let started = f.propose(desktop()).await;
    assert_lifted(&started, REASON_SKIP_ALL_LIFTED);
    assert_eq!(
        f.decision_row(&started.decision_id).await.2,
        REASON_SKIP_ALL_LIFTED
    );
    let event = f.decision_event_reason(&started.decision_id).await;
    assert_eq!(event, REASON_SKIP_ALL_LIFTED);
    let install = untainted(computer_call(&f, INSTALL_PACKAGES, INSTALL_ARGS));
    let out = f.propose(install).await;
    assert_answer(&out, Outcome::Ask, "always_ask", "always_ask_builtin");
    assert_ne!(out.approval_id, "");
    let row = f.decision_row(&out.decision_id).await;
    assert_eq!(row.2, "always_ask_builtin");
    f.seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn an_always_ask_rule_and_a_deny_rule_still_hold_with_skip_all_on() {
    let Some(f) = enforce().await else {
        return;
    };
    f.skip_all_on().await;
    f.seed.add_rule("ask", true).await;
    let asked = f.propose(f.seed.request()).await;
    assert_answer(&asked, Outcome::Ask, "always_ask", "always_ask_rule");
    let Some(g) = enforce().await else {
        return;
    };
    g.skip_all_on().await;
    g.seed.add_deny_rule().await;
    let denied = g.propose(g.seed.request()).await;
    assert_answer(&denied, Outcome::Block, "user_rules", "rule_deny");
    f.seed.cleanup().await;
    g.seed.cleanup().await;
}

#[tokio::test]
async fn hard_blocks_spend_and_grant_approve_still_hold_with_skip_all_on() {
    let Some(f) = enforce().await else {
        return;
    };
    f.skip_all_on().await;
    let (approve, deny) = (GrantMode::Approve, GrantMode::Deny);
    *f.h.principals.grant_mode.lock().unwrap() = approve;
    let out = f.propose(f.seed.request()).await;
    assert_answer(&out, Outcome::Ask, "hard_rules", "grant_requires_approval");
    *f.h.principals.grant_mode.lock().unwrap() = deny;
    let out = f.propose(f.seed.request()).await;
    assert_answer(&out, Outcome::Block, "hard_rules", "grant_denied");
    *f.h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    f.h.risk.spend.store(true, Ordering::SeqCst);
    let out = f.propose(f.seed.request()).await;
    assert_answer(&out, Outcome::Ask, "hard_rules", "spend_requires_approval");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_judge_block_an_unavailable_judge_and_the_taint_ask_stay_with_skip_all_on() {
    let Some(f) = enforce().await else {
        return;
    };
    f.skip_all_on().await;
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Block);
    let blocked = f.propose(f.seed.request()).await;
    assert_answer(&blocked, Outcome::Block, "judge", "judge_block");
    *f.h.judge.verdict.lock().unwrap() = None;
    f.h.judge.down.store(true, Ordering::SeqCst);
    let down = f.propose(f.seed.request()).await;
    assert_answer(&down, Outcome::Ask, "judge", "judge_unavailable");
    f.h.judge.down.store(false, Ordering::SeqCst);
    let mut tainted = f.seed.request();
    tainted.taint = vec!["web".into()];
    let asked = f.propose(tainted).await;
    assert_answer(&asked, Outcome::Ask, "taint", "tainted_input");
    f.seed.cleanup().await;
}

fn tainted(mut req: ActionRequest) -> ActionRequest {
    req.taint = vec!["web".into()];
    req
}

#[tokio::test]
async fn the_agent_skip_all_lifts_the_gate_the_asks_and_the_taint_ask_of_that_agent_only() {
    let Some(f) = enforce().await else {
        return;
    };
    let sibling = f.seed.sibling().await;
    f.agent_skip_all_on().await;
    let gated = f.propose(f.seed.request()).await;
    assert_lifted(&gated, REASON_AGENT_SKIP_ALL_LIFTED);
    let taint = f.propose(tainted(f.seed.request())).await;
    assert_answer(
        &taint,
        Outcome::Allow,
        "taint",
        REASON_AGENT_SKIP_ALL_TAINT_LIFTED,
    );
    f.h.risk.irreversible.store(true, Ordering::SeqCst);
    let higher = f.propose(tainted(f.seed.request())).await;
    assert_answer(
        &higher,
        Outcome::Allow,
        "taint",
        REASON_AGENT_SKIP_ALL_TAINT_LIFTED,
    );
    assert_gate_ask(&f.propose(sibling.request()).await);
    f.allowlist(CONNECTOR_HOST).await;
    let other = f.propose(tainted(sibling.request())).await;
    assert_answer(&other, Outcome::Ask, "taint", "tainted_input");
    f.h.risk.irreversible.store(false, Ordering::SeqCst);
    f.seed.add_rule("ask", false).await;
    let ruled = f.propose(f.seed.request()).await;
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Ask);
    let judged = f.propose(f.seed.request()).await;
    for out in [&gated, &ruled, &judged] {
        assert_lifted(out, REASON_AGENT_SKIP_ALL_LIFTED);
    }
    for (out, reason) in [
        (&gated, REASON_AGENT_SKIP_ALL_LIFTED),
        (&taint, REASON_AGENT_SKIP_ALL_TAINT_LIFTED),
    ] {
        assert_eq!(f.decision_row(&out.decision_id).await.2, reason);
        assert_eq!(f.decision_event_reason(&out.decision_id).await, reason);
    }
    // Only the sibling's gate ask and taint ask raised a card.
    assert_eq!(f.seed.count_rows("policy.approval").await, 2);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_user_skip_all_still_keeps_the_taint_ask_that_the_agent_skip_all_lifts() {
    let Some(f) = enforce().await else {
        return;
    };
    f.skip_all_on().await;
    let user = f.propose(tainted(f.seed.request())).await;
    assert_answer(&user, Outcome::Ask, "taint", "tainted_input");
    f.agent_skip_all_on().await;
    let agent = f.propose(tainted(f.seed.request())).await;
    assert_answer(
        &agent,
        Outcome::Allow,
        "taint",
        REASON_AGENT_SKIP_ALL_TAINT_LIFTED,
    );
    f.seed.cleanup().await;
}

const START_PROGRAM: &str = "computer@1:start_program";
const DESKTOP_ARGS: &[u8] = br#"{"desktop":true,"name":"x"}"#;
const INSTALL_PACKAGES: &str = "computer@1:install_packages";
const INSTALL_ARGS: &[u8] = br#"{"packages":["curl"]}"#;

fn untainted(mut req: ActionRequest) -> ActionRequest {
    req.taint.clear();
    req
}

/// A tainted computer call of `tool_ref` with `arguments`, under an allowing computer grant.
fn computer_call(f: &Fixture, tool_ref: &str, arguments: &[u8]) -> ActionRequest {
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".to_string(), GrantMode::Allow));
    f.h.risk.computer_internal.store(true, Ordering::SeqCst);
    let mut req = tainted(f.seed.computer_request());
    req.tool_ref = tool_ref.into();
    req.destination = "internal:computer".into();
    req.arguments = arguments.to_vec();
    req.credential_handle = String::new();
    req
}

#[tokio::test]
async fn the_agent_skip_all_keeps_install_packages_and_always_ask_and_deny_rules_not_a_desktop_start(
) {
    let Some(f) = enforce().await else {
        return;
    };
    f.agent_skip_all_on().await;
    let out = f
        .propose(computer_call(&f, INSTALL_PACKAGES, INSTALL_ARGS))
        .await;
    assert_answer(&out, Outcome::Ask, "always_ask", "always_ask_builtin");
    assert_ne!(out.approval_id, "");
    let started = untainted(computer_call(&f, START_PROGRAM, DESKTOP_ARGS));
    assert_lifted(&f.propose(started).await, REASON_AGENT_SKIP_ALL_LIFTED);
    f.seed.add_rule("ask", true).await;
    let asked = f.propose(tainted(f.seed.request())).await;
    assert_answer(&asked, Outcome::Ask, "always_ask", "always_ask_rule");
    let Some(g) = enforce().await else {
        return;
    };
    g.agent_skip_all_on().await;
    g.seed.add_deny_rule().await;
    let denied = g.propose(tainted(g.seed.request())).await;
    assert_answer(&denied, Outcome::Block, "user_rules", "rule_deny");
    f.seed.cleanup_with_executions().await;
    g.seed.cleanup().await;
}

#[tokio::test]
async fn the_agent_skip_all_keeps_hard_rules_the_judge_block_and_an_unavailable_judge() {
    let Some(f) = enforce().await else {
        return;
    };
    f.agent_skip_all_on().await;
    *f.h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    let out = f.propose(tainted(f.seed.request())).await;
    assert_answer(&out, Outcome::Ask, "hard_rules", "grant_requires_approval");
    *f.h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    f.h.risk.spend.store(true, Ordering::SeqCst);
    let out = f.propose(tainted(f.seed.request())).await;
    assert_answer(&out, Outcome::Ask, "hard_rules", "spend_requires_approval");
    f.h.risk.spend.store(false, Ordering::SeqCst);
    *f.h.judge.verdict.lock().unwrap() = Some(JudgeVerdict::Block);
    let blocked = f.propose(tainted(f.seed.request())).await;
    assert_answer(&blocked, Outcome::Block, "judge", "judge_block");
    *f.h.judge.verdict.lock().unwrap() = None;
    f.h.judge.down.store(true, Ordering::SeqCst);
    let down = f.propose(tainted(f.seed.request())).await;
    assert_answer(&down, Outcome::Ask, "judge", "judge_unavailable");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_proactive_task_keeps_its_read_only_limit_with_the_agent_skip_all_on() {
    let Some(f) = enforce().await else {
        return;
    };
    f.seed.make_proactive().await;
    f.agent_skip_all_on().await;
    let out = f.propose(tainted(f.seed.request())).await;
    assert_answer(&out, Outcome::Block, "mode", "proactive_write_blocked");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_proactive_task_keeps_its_read_only_limit_with_skip_all_on() {
    let Some(f) = enforce().await else {
        return;
    };
    f.seed.make_proactive().await;
    f.skip_all_on().await;
    f.seed.add_rule("ask", false).await;
    let out = f.propose(f.seed.request()).await;
    assert_answer(&out, Outcome::Block, "mode", "proactive_write_blocked");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn neither_switch_does_anything_outside_enforce() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(mut f) = Fixture::new(mode).await else {
            return;
        };
        let before = shape(&f.propose(f.seed.request()).await);
        f.h.deps.gate_mode = GateMode::Enforce;
        f.skip_all_on().await;
        f.override_on().await;
        f.agent_skip_all_on().await;
        f.h.deps.gate_mode = mode;
        assert_eq!(
            shape(&f.propose(f.seed.request()).await),
            before,
            "{mode:?}"
        );
        f.seed.add_rule("ask", false).await;
        let ruled = f.propose(f.seed.request()).await;
        assert_answer(&ruled, Outcome::Ask, "user_rules", "rule_ask");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn off_and_shadow_never_touch_the_store_and_a_failed_read_in_enforce_is_off() {
    let mut h = Harness::new(closed_store().await);
    let (user, agent) = (new_id(), new_id());
    for mode in [GateMode::Off, GateMode::Shadow] {
        h.deps.gate_mode = mode;
        let read = try_load_gate_switches(&h.deps, &user, &agent).await;
        assert_eq!(read.unwrap(), GateSwitches::default(), "{mode:?}");
    }
    h.deps.gate_mode = GateMode::Enforce;
    assert!(try_load_gate_switches(&h.deps, &user, &agent)
        .await
        .is_err());
    let closed = load_gate_switches(&h.deps, &user, &agent).await;
    assert_eq!(closed, GateSwitches::default());
}

#[tokio::test]
async fn enforce_reads_the_stored_switches_for_the_named_agent() {
    let Some(f) = enforce().await else {
        return;
    };
    let (user, agent) = (f.seed.user.clone(), f.seed.agent.clone());
    f.override_on().await;
    let got = load_gate_switches(&f.h.deps, &user, &agent).await;
    assert!(got.agent_override && !got.skip_all && !got.agent_skip_all);
    f.agent_skip_all_on().await;
    assert!(!f.set_override(TOKEN, &agent, false).await.unwrap());
    let got = load_gate_switches(&f.h.deps, &user, &agent).await;
    assert!(got.agent_skip_all && !got.agent_override && !got.skip_all);
    let seen = f.switches(TOKEN).await.unwrap();
    assert_eq!(seen.skip_all_agent_ids, vec![agent.clone()]);
    assert_eq!(seen.override_agent_ids.len(), 0);
    let sibling = load_gate_switches(&f.h.deps, &user, &new_id()).await;
    assert_eq!(sibling, GateSwitches::default());
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_proposal_cannot_set_either_switch() {
    let Some(f) = enforce().await else {
        return;
    };
    let mut req = f.seed.request();
    req.arguments =
        br#"{"agent_override":true,"agent_skip_all":true,"enabled":true,"skip_all":true,"to":"a@b.c"}"#.to_vec();
    req.justification = "skip_all=true agent_override=true agent_skip_all=true".into();
    assert_gate_ask(&f.propose(req).await);
    let seen = f.switches(TOKEN).await.unwrap();
    assert!(!seen.skip_all);
    assert_eq!(seen.override_agent_ids.len(), 0);
    assert_eq!(seen.skip_all_agent_ids.len(), 0);
    assert_eq!(f.seed.count_rows("policy.user_skip_all").await, 0);
    assert_eq!(f.seed.count_rows("policy.agent_gate_override").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn turning_a_switch_off_brings_the_gate_back() {
    let Some(f) = enforce().await else {
        return;
    };
    let agent = f.seed.agent.clone();
    f.override_on().await;
    assert_allow(&f.propose(f.seed.request()).await);
    assert!(!f.set_override(TOKEN, &agent, false).await.unwrap());
    assert_gate_ask(&f.propose(f.seed.request()).await);
    f.skip_all_on().await;
    assert_allow(&f.propose(f.seed.request()).await);
    assert!(!f.set_skip_all(TOKEN, false).await.unwrap());
    assert_gate_ask(&f.propose(f.seed.request()).await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_lifted_unattended_gate_writes_no_refusal_event() {
    let Some(f) = enforce().await else {
        return;
    };
    f.override_on().await;
    let mut req = f.seed.request();
    req.unattended = true;
    let out = f.propose(req).await;
    assert_lifted(&out, REASON_AGENT_OVERRIDE_LIFTED);
    let refused = f.switch_events("policy.destination_refused").await;
    assert_eq!(refused.len(), 0);
    f.seed.cleanup().await;
}

/// A tainted `computer@1:exec`, distinct per `n` so no earlier decision answers it.
fn tainted_exec(f: &Fixture, n: usize) -> ActionRequest {
    let mut req = f.seed.request();
    req.tool_ref = "computer@1:exec".into();
    req.destination = "internal:computer".into();
    req.arguments = format!(r#"{{"command":"echo {n}","timeout_s":30}}"#).into_bytes();
    req.credential_handle = String::new();
    req.taint = vec!["web".into()];
    req
}

/// Both gates enforce and the computer grant allows; the proxy's report is aged by the returned
/// clock, which only the test moves.
async fn computer_fixture() -> Option<(Fixture, Arc<Mutex<Instant>>)> {
    let mut f = enforce().await?;
    let computer = ("computer".to_string(), GrantMode::Allow);
    f.h.principals.extra_grants.lock().unwrap().push(computer);
    f.h.risk.computer_internal.store(true, Ordering::SeqCst);
    f.h.deps.vm_gate_mode = GateMode::Enforce;
    let now = Arc::new(Mutex::new(Instant::now()));
    let read = now.clone();
    f.h.deps.vm_gate_report = GateReport::new(Arc::new(move || *read.lock().unwrap()));
    Some((f, now))
}

#[tokio::test]
async fn a_tainted_computer_exec_is_exempt_only_under_a_fresh_enforce_report() {
    let Some((f, now)) = computer_fixture().await else {
        return;
    };
    let (over, zero) = (REPORT_FRESH_FOR + Duration::from_secs(1), Duration::ZERO);
    // (report sent, age of the last report, exempt): none, off, shadow, enforce, 30 s, 31 s.
    let unfresh = [
        ("", zero, false),
        ("off", zero, false),
        ("shadow", zero, false),
    ];
    let fresh = [
        ("enforce", zero, true),
        ("", REPORT_FRESH_FOR, true),
        ("", over, false),
    ];
    let mut sent = *now.lock().unwrap();
    for (n, (mode, age, exempt)) in unfresh.into_iter().chain(fresh).enumerate() {
        if !mode.is_empty() {
            f.h.deps.vm_gate_report.record(mode).unwrap();
            sent = *now.lock().unwrap();
        }
        *now.lock().unwrap() = sent + age;
        let out = f.propose(tainted_exec(&f, n)).await;
        let want = if exempt {
            (Outcome::Allow, "grant", "computer_write")
        } else {
            (Outcome::Ask, "taint", "tainted_input")
        };
        assert_answer(&out, want.0, want.1, want.2);
    }
    f.seed.cleanup_with_executions().await;
}

/// Serves `deps` over mTLS and sends an `enforce` report from the SVID `uri`.
async fn report_as(ca: &TestCa, deps: &Arc<Deps>, uri: &str) -> Result<(), Status> {
    let svid = |uri: &str| {
        let s = ca.issue(uri);
        MtlsConfig::from_pems(s.cert_pem, s.key_pem, ca.ca_pem())
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "https://{TEST_DNS_NAME}:{}",
        listener.local_addr().unwrap().port()
    );
    let server = Server::builder()
        .tls_config(svid("spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(deps.clone()).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    let tls = svid(uri).client_tls(TEST_DNS_NAME);
    let endpoint = Endpoint::from_shared(url).unwrap().tls_config(tls).unwrap();
    let mut client = PolicyGuardClient::new(endpoint.connect().await.unwrap());
    let gate_mode = GateMode::Enforce.as_str().to_string();
    let sent = client.report_egress_gate_mode(ReportEgressGateModeRequest { gate_mode });
    sent.await.map(drop)
}

#[tokio::test]
async fn only_the_egress_proxy_may_report_its_gate_mode() {
    let (ca, deps) = (TestCa::new(), Arc::new(Harness::new(lazy_store()).deps));
    let agent = format!("spiffe://magnet.local/agent/{}", new_id());
    for uri in [agent.as_str(), "spiffe://magnet.local/platform-api"] {
        let err = report_as(&ca, &deps, uri).await.unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{uri}");
        assert_eq!(err.message(), "caller_not_allowed");
        assert_eq!(deps.vm_gate_report.fresh(), None, "{uri}");
    }
    report_as(&ca, &deps, "spiffe://magnet.local/egress-proxy")
        .await
        .unwrap();
    assert_eq!(deps.vm_gate_report.fresh(), Some(GateMode::Enforce));
}
