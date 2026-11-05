//! What the gate switches lift and keep on a proposal, through the public handlers (DB-gated on
//! `DATABASE_URL`). The pure stage logic is in `eval/switches.rs`.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::gate::{assert_allow, assert_gate_ask, shape, Fixture, CONNECTOR_HOST, TOKEN};
use common::{new_id, Harness};
use guard_proto::guard::v1::{ActionOutcome, GrantMode, JudgeVerdict, Outcome};
use policy_guard::api::{load_gate_switches, try_load_gate_switches};
use policy_guard::config::GateMode;
use policy_guard::eval::switches::{
    GateSwitches, REASON_AGENT_OVERRIDE_LIFTED, REASON_SKIP_ALL_LIFTED,
};
use policy_guard::store::Store;
use sqlx::postgres::PgPoolOptions;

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
async fn install_packages_still_asks_with_skip_all_on_and_is_audited() {
    let Some(f) = enforce().await else {
        return;
    };
    f.skip_all_on().await;
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".to_string(), GrantMode::Allow));
    f.h.risk.computer_internal.store(true, Ordering::SeqCst);
    let mut req = f.seed.computer_request();
    req.tool_ref = "computer@1:install_packages".into();
    req.destination = "internal:computer".into();
    req.arguments = br#"{"packages":["curl"]}"#.to_vec();
    req.credential_handle = String::new();
    let out = f.propose(req).await;
    assert_answer(&out, Outcome::Ask, "always_ask", "always_ask_builtin");
    assert_ne!(out.approval_id, "");
    let row = f.decision_row(&out.decision_id).await;
    assert_eq!(row.2, "always_ask_builtin");
    f.seed.cleanup().await;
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
    assert!(got.agent_override && !got.skip_all);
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
        br#"{"agent_override":true,"enabled":true,"skip_all":true,"to":"a@b.c"}"#.to_vec();
    req.justification = "skip_all=true agent_override=true".into();
    assert_gate_ask(&f.propose(req).await);
    let seen = f.switches(TOKEN).await.unwrap();
    assert!(!seen.skip_all);
    assert_eq!(seen.override_agent_ids.len(), 0);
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
