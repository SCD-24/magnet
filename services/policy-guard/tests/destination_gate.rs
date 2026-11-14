//! Destination gate through the public handlers: modes, what passes, grants and unattended runs.
//! The stage order itself is in `eval/gate.rs`; decision scope and cards in `destination_cards.rs`.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use common::gate::*;
use common::{new_id, Harness};
use guard_proto::guard::v1::action_result::Result as ItemResult;
use guard_proto::guard::v1::{
    ActionBatch, ApprovalScope, ConvertApprovalToRuleRequest, GrantMode, Outcome,
};
use policy_guard::api::{
    apply_gate, convert_approval_to_rule, propose_action, propose_actions, GateInput,
};
use policy_guard::config::GateMode;
use policy_guard::eval::gate::{REASON_NOT_ALLOWED, REASON_UNATTENDED, STAGE_GATE};
use policy_guard::eval::{AgentMode, Decision, EvalCtx, RiskClass, Stage};
use policy_guard::store::Store;
use sqlx::postgres::PgPoolOptions;
use tonic::Code;
use tracing_subscriber::fmt::MakeWriter;

/// A tool call ctx waiting for the judge.
fn ctx(args: &serde_json::Value) -> EvalCtx<'_> {
    EvalCtx {
        agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        tool_ref: "web_fetch@1:fetch",
        destination: FETCH_URL,
        host: Some(FETCH_HOST),
        arguments: args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::Read,
        allowed_domains: &[],
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    }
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
async fn off_makes_no_store_or_registry_call_while_enforce_on_the_same_store_fails() {
    let mut h = Harness::new(closed_store().await);
    let args = serde_json::Value::Null;
    let ctx = ctx(&args);
    let waiting = Stage::NeedsJudge(Decision::allow("grant", "grant_allow"));
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    let (user_id, task_id, grants) = (id, id, None);
    let input = GateInput {
        user_id,
        task_id,
        grants,
    };
    let off = apply_gate(&h.deps, &input, &ctx, waiting.clone())
        .await
        .unwrap();
    assert_eq!(off, waiting);
    assert_eq!(h.principals.list_grants_calls.load(Ordering::SeqCst), 0);
    h.deps.gate_mode = GateMode::Enforce;
    let err = apply_gate(&h.deps, &input, &ctx, waiting.clone())
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    h.deps.gate_mode = GateMode::Shadow;
    let shadow = apply_gate(&h.deps, &input, &ctx, waiting.clone())
        .await
        .unwrap();
    assert_eq!(shadow, waiting, "a failed lookup in shadow changes nothing");
}

/// The decision a new host gets, with the judge's input, in `mode`.
async fn run_in_mode(
    mode: GateMode,
) -> Option<(Vec<(i32, String, String, bool)>, Vec<usize>, usize)> {
    let f = Fixture::new(mode).await?;
    f.read_tools();
    let mut shapes = Vec::new();
    let mut judged = Vec::new();
    for req in [f.fetch(), f.search()] {
        shapes.push(shape(&f.propose(req).await));
        judged.push(f.judge_calls());
    }
    let listed = f.h.principals.list_grants_calls.load(Ordering::SeqCst);
    Some((shapes, judged, listed))
}

#[tokio::test]
async fn off_decides_a_new_host_as_before_with_the_judge_and_nothing_else() {
    let Some((shapes, judged, listed)) = run_in_mode(GateMode::Off).await else {
        return;
    };
    for s in &shapes {
        assert_eq!(
            s,
            &(
                Outcome::Allow as i32,
                "grant".into(),
                "grant_allow".into(),
                true
            )
        );
    }
    assert_eq!(judged, [1, 2]);
    assert_eq!(
        listed, 2,
        "one grant listing per proposal, none added by the gate"
    );
}

#[tokio::test]
async fn off_leaves_the_judge_input_unchanged() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    f.read_tools();
    let req = f.fetch();
    f.propose(req.clone()).await;
    let seen = f.h.judge.last.lock().unwrap().clone().unwrap();
    assert_eq!(seen.destination, FETCH_URL);
    assert_eq!(
        seen.action_summary,
        format!("web_fetch@1:fetch -> {FETCH_URL}\nargs: {{\"url\":\"{FETCH_URL}\"}}")
    );
    assert_eq!(seen.tool_ref, req.tool_ref);
    assert_eq!(seen.taint.len(), 0);
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl MakeWriter<'_> for Captured {
    type Writer = Self;
    fn make_writer(&self) -> Self {
        self.clone()
    }
}

#[tokio::test]
async fn shadow_decides_as_off_and_logs_what_the_gate_would_do() {
    let Some(off) = run_in_mode(GateMode::Off).await else {
        return;
    };
    let logs = Captured::default();
    let subscriber = tracing_subscriber::fmt().with_writer(logs.clone()).finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    let shadow = run_in_mode(GateMode::Shadow).await.unwrap();
    assert_eq!(shadow.0, off.0);
    assert_eq!(shadow.1, off.1);
    let text = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert!(text.contains("destination gate shadow"), "{text}");
    assert!(text.contains(FETCH_HOST), "{text}");
    assert!(text.contains(REASON_NOT_ALLOWED), "{text}");
}

#[tokio::test]
async fn enforce_asks_for_a_new_host_on_fetch_search_and_a_connector_write_without_the_judge() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    assert_gate_ask(&f.propose(f.fetch()).await);
    assert_gate_ask(&f.propose(f.search()).await);
    f.h.risk.read.store(false, Ordering::SeqCst);
    assert_gate_ask(&f.propose(f.seed.request()).await);
    assert_eq!(f.judge_calls(), 0);
    assert_eq!(f.h.dispatches(), 0);
}

#[tokio::test]
async fn internal_and_agent_destinations_are_not_gated() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".into(), GrantMode::Allow));
    assert_allow(&f.propose(files_read(&f.seed)).await);
    let recipient = f.seed.sibling().await;
    let msg = f.seed.message_request(&recipient.agent);
    let out = propose_action(&f.h.deps, &f.seed.agent, msg).await.unwrap();
    assert_eq!(out.stage, "grant");
    assert_allow(&out);
}

#[tokio::test]
async fn a_converted_rule_passes_for_its_tool_and_host_only() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let asked = f.propose(f.fetch()).await;
    assert_gate_ask(&asked);
    f.decide(&asked.approval_id, true, TOKEN, ApprovalScope::Unspecified)
        .await
        .unwrap();
    let req = ConvertApprovalToRuleRequest {
        approval_id: asked.approval_id.clone(),
        user_oidc_token: TOKEN.into(),
    };
    convert_approval_to_rule(&f.h.deps, req).await.unwrap();
    let ruled = f.propose(f.fetch()).await;
    assert_allow(&ruled);
    assert_eq!(ruled.reason, "rule_allow");
    assert_gate_ask(&f.propose(f.search()).await);
}

#[tokio::test]
async fn the_allowlist_passes_and_the_judge_still_runs() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    assert_gate_ask(&f.propose(f.search()).await);
    f.allowlist("api.search.brave.com").await;
    let allowed = f.propose(f.search()).await;
    assert_allow(&allowed);
    assert_eq!(allowed.reason, "grant_allow");
    assert_eq!(f.judge_calls(), 1);
}

#[tokio::test]
async fn a_grant_passes_until_its_run_ends_or_it_expires_and_only_for_its_agent_and_run() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let (agent, run) = (f.seed.agent.clone(), f.run.clone());
    f.grant(&new_id(), &run, FETCH_HOST, TTL_SECS).await;
    assert_gate_ask(&f.propose(f.fetch()).await);
    f.grant(&agent, &new_id(), FETCH_HOST, TTL_SECS).await;
    assert_gate_ask(&f.propose(f.fetch()).await);
    f.grant(&agent, &run, FETCH_HOST, EXPIRED_TTL_SECS).await;
    assert_gate_ask(&f.propose(f.fetch()).await);
    f.grant(&agent, &run, FETCH_HOST, TTL_SECS).await;
    assert_allow(&f.propose(f.fetch()).await);
    let later = f.fetch();
    set_task_run(&f.seed, &f.seed.task, &run, "done").await;
    assert_gate_ask(&f.propose(later).await);
}

#[tokio::test]
async fn a_live_grant_of_another_run_of_the_same_agent_does_not_apply() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let other_run = new_id();
    let other_task = f.task_in_run(&other_run).await;
    f.grant(&f.seed.agent, &other_run, FETCH_HOST, TTL_SECS)
        .await;
    assert_gate_ask(&f.propose(f.fetch()).await);
    f.seed
        .exec(
            "UPDATE runtime.task SET definition_version = 3 WHERE id = $1::text",
            &other_task,
        )
        .await;
    let mut in_other_run = f.fetch();
    in_other_run.task_id = other_task;
    assert_allow(&f.propose(in_other_run).await);
}

#[tokio::test]
async fn high_risk_never_uses_a_grant_and_its_approval_still_needs_step_up() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.h.risk.irreversible.store(true, Ordering::SeqCst);
    f.grant(&f.seed.agent, &f.run, CONNECTOR_HOST, TTL_SECS)
        .await;
    let asked = f.propose(f.seed.request()).await;
    assert_gate_ask(&asked);
    let err = f
        .decide(&asked.approval_id, true, TOKEN, ApprovalScope::Once)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "step_up_required");
    let err = f
        .decide(&asked.approval_id, true, STEP_UP_TOKEN, ApprovalScope::Run)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "run_scope_high_risk");
    f.decide(&asked.approval_id, true, STEP_UP_TOKEN, ApprovalScope::Once)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_unattended_new_host_fails_and_notifies_without_a_card() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let mut req = f.fetch();
    req.unattended = true;
    let out = f.propose(req).await;
    assert_eq!(out.outcome, Outcome::Block as i32);
    assert_eq!(out.stage, STAGE_GATE);
    assert_eq!(out.reason, REASON_UNATTENDED);
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    assert_eq!(f.judge_calls(), 0);
    assert_eq!(f.refused_host_event().await, FETCH_HOST);
}

#[tokio::test]
async fn a_batch_is_gated_like_a_single_proposal() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let batch = ActionBatch {
        actions: vec![f.fetch()],
    };
    let agent = f.seed.agent.clone();
    let out = propose_actions(&f.h.deps, &agent, batch).await.unwrap();
    let Some(ItemResult::Outcome(item)) = out.results[0].result.clone() else {
        panic!("{out:?}");
    };
    assert_gate_ask(&item);
    assert_eq!(f.judge_calls(), 0);
}
