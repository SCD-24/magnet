//! The stored `runtime.task.unattended` fact: a task flagged unattended with no routine is held to
//! the unattended destination rule, an unflagged one is not, and the restart-continuation exception
//! still lifts the unattended block (DB-gated on `DATABASE_URL`).
#![allow(clippy::result_large_err)]
mod common;

use common::gate::*;
use guard_proto::guard::v1::{EgressApprovalResult, Outcome};
use policy_guard::config::GateMode;
use policy_guard::eval::gate::{REASON_UNATTENDED, STAGE_GATE};
use policy_guard::eval::{
    run_stages, AgentMode, EvalCtx, RestartFacts, RiskClass, Stage, RESTART_REQUESTER,
    START_PROGRAM_TOOL_REF,
};
use policy_guard::store::RecordedProgram;

async fn set_task(f: &Fixture, set: &str) {
    let sql = format!("UPDATE runtime.task SET {set} WHERE id = $1::text");
    f.seed.exec(sqlx::AssertSqlSafe(sql), &f.seed.task).await;
}

#[tokio::test]
async fn a_stored_unattended_task_with_no_routine_is_refused_a_new_host() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    set_task(&f, "unattended = true").await;
    f.read_tools();
    let raised = f.raise(&f.seed.agent, FETCH_HOST).await;
    assert_eq!(raised.result(), EgressApprovalResult::Unattended);
    assert_eq!(f.pending_cards().await, 0);
    let out = f.propose(f.fetch()).await;
    assert_eq!(out.outcome, Outcome::Block as i32, "{out:?}");
    assert_eq!(
        (out.stage.as_str(), out.reason.as_str()),
        (STAGE_GATE, REASON_UNATTENDED)
    );
    assert_eq!(f.seed.count_rows("policy.approval").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_task_stored_attended_with_no_routine_is_unchanged() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let raised = f.raise(&f.seed.agent, FETCH_HOST).await;
    assert_eq!(raised.result(), EgressApprovalResult::Raised);
    let out = f.propose(f.fetch()).await;
    assert_gate_ask(&out);
    f.seed.cleanup().await;
}

/// `start_program` of the recorded `app`, at the risk and unattended flag the Guard derives.
fn start<'a>(
    args: &'a serde_json::Value,
    unattended: bool,
    facts: RestartFacts<'a>,
) -> EvalCtx<'a> {
    EvalCtx {
        agent_id: facts
            .principal
            .owner_agent_id
            .as_deref()
            .unwrap_or_default(),
        tool_ref: START_PROGRAM_TOOL_REF,
        destination: "internal:computer",
        host: None,
        arguments: args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteIrreversible,
        allowed_domains: &[],
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended,
        restart: Some(facts),
    }
}

fn reason_of(stage: &Stage) -> &str {
    match stage {
        Stage::Done(d) | Stage::NeedsJudge(d) => &d.reason,
    }
}

#[tokio::test]
async fn a_stored_unattended_restart_continuation_still_lifts_the_unattended_block() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let store = &f.h.deps.store;
    let args = serde_json::json!({"name": "app", "command": "xterm"});
    let row = RecordedProgram {
        user_id: f.seed.user.clone(),
        agent_id: f.seed.agent.clone(),
        name: "app".into(),
        command: "xterm".into(),
        desktop: false,
        args: args.clone(),
        restart_count: 0,
        restarts_window_start: None,
    };
    set_task(&f, "unattended = true").await;
    let user = store.task_principal(&f.seed.task).await.unwrap().unwrap();
    let facts = RestartFacts {
        principal: &user,
        recorded: Some(&row),
        now: 1_800_000_000,
    };
    let stage = run_stages(
        GateMode::Enforce,
        GateMode::Enforce,
        &start(&args, user.unattended(), facts),
    );
    assert_eq!(
        reason_of(&stage),
        "unattended_high_risk",
        "a user task stays blocked"
    );
    set_task(&f, "requested_by = 'computer-runtime:restart'").await;
    let restart = store.task_principal(&f.seed.task).await.unwrap().unwrap();
    assert_eq!(restart.requested_by.as_deref(), Some(RESTART_REQUESTER));
    assert!(restart.unattended() && restart.routine_id.is_none());
    let facts = RestartFacts {
        principal: &restart,
        recorded: Some(&row),
        now: 1_800_000_000,
    };
    let stage = run_stages(
        GateMode::Enforce,
        GateMode::Enforce,
        &start(&args, restart.unattended(), facts),
    );
    assert_ne!(reason_of(&stage), "unattended_high_risk", "{stage:?}");
    f.seed.cleanup().await;
}
