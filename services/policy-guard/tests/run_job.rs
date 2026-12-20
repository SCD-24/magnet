#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::gate::Fixture;
use guard_proto::guard::v1::{GrantMode as ProtoGrantMode, Outcome as ProtoOutcome};
use policy_guard::config::GateMode;
use policy_guard::eval::{
    run_stages, AgentMode, EvalCtx, Grant, GrantMode, Outcome, RiskClass, Stage,
};
use serde_json::{json, Value};

const RUN_JOB: &str = "computer@1:run_job";

const COMPUTER_DESTINATION: &str = "internal:computer";

const UNATTENDED_HIGH_RISK: &str = "unattended_high_risk";

fn job_args() -> Value {
    json!({"name": "build", "command": "cargo test", "minutes": 30})
}

fn registry_job_args() -> Value {
    json!({"name": "build", "command": "cargo test", "minutes": 30,
           "net": "registries", "cwd": "~/project"})
}

fn allow_grant() -> Grant {
    Grant {
        mode: GrantMode::Allow,
        limits: json!({}),
        actions: Some(every_test_actions()),
    }
}

fn ctx<'a>(
    tool_ref: &'a str,
    risk: RiskClass,
    args: &'a Value,
    grant: &'a Grant,
    domains: &'a [String],
) -> EvalCtx<'a> {
    EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: COMPUTER_DESTINATION,
        host: None,
        arguments: args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk,
        allowed_domains: domains,
        credential_handle: "",
        destination_arg: "",
        grant: Some(grant),
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    }
}

fn stages(ctx: &EvalCtx<'_>) -> Stage {
    run_stages(GateMode::Enforce, GateMode::Enforce, ctx)
}

fn run_job_stage(args: &Value, unattended: bool) -> Stage {
    let grant = allow_grant();
    let domains = [COMPUTER_DESTINATION.to_string()];
    let base = ctx(RUN_JOB, RiskClass::WriteReversible, args, &grant, &domains);
    stages(&EvalCtx { unattended, ..base })
}

fn assert_allowed_without_judge(stage: &Stage) {
    let Stage::Done(d) = stage else {
        panic!("run_job must not wait on the intent judge: {stage:?}");
    };
    assert_eq!(d.outcome, Outcome::Allow, "{d:?}");
    assert_ne!(d.reason, UNATTENDED_HIGH_RISK, "{d:?}");
}

#[test]
fn an_attended_run_job_is_allowed_without_the_judge() {
    assert_allowed_without_judge(&run_job_stage(&job_args(), false));
}

#[test]
fn an_unattended_run_job_is_allowed_and_not_refused_as_high_risk() {
    assert_allowed_without_judge(&run_job_stage(&job_args(), true));
}

#[test]
fn a_registry_run_job_with_a_cwd_is_allowed_attended_and_unattended() {
    let args = registry_job_args();
    for unattended in [false, true] {
        assert_allowed_without_judge(&run_job_stage(&args, unattended));
    }
}

#[test]
fn an_unattended_irreversible_start_program_is_refused_as_high_risk() {
    let args = job_args();
    let grant = allow_grant();
    let domains = [COMPUTER_DESTINATION.to_string()];
    let base = ctx(
        "computer@1:start_program",
        RiskClass::WriteIrreversible,
        &args,
        &grant,
        &domains,
    );
    let Stage::Done(d) = stages(&EvalCtx {
        unattended: true,
        ..base
    }) else {
        panic!("the unattended block is terminal");
    };
    assert_eq!(
        (d.outcome, d.reason.as_str()),
        (Outcome::Block, UNATTENDED_HIGH_RISK)
    );
}

#[test]
fn the_user_holding_control_blocks_run_job_as_it_blocks_exec() {
    let args = job_args();
    let grant = allow_grant();
    let domains = [COMPUTER_DESTINATION.to_string()];
    let held = |tool_ref| {
        let base = ctx(
            tool_ref,
            RiskClass::WriteReversible,
            &args,
            &grant,
            &domains,
        );
        stages(&EvalCtx {
            control_held_by_user: true,
            ..base
        })
    };
    let exec = held("computer@1:exec");
    let Stage::Done(d) = &exec else {
        panic!("the control hold is terminal: {exec:?}");
    };
    assert_eq!(
        (d.outcome, d.reason.as_str()),
        (Outcome::Block, "control_held_by_user")
    );
    assert_eq!(held(RUN_JOB), exec);
}

#[tokio::test]
async fn a_stored_unattended_task_proposing_run_job_is_not_blocked() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sql = "UPDATE runtime.task SET unattended = true WHERE id = $1::text";
    f.seed.exec(sql, &f.seed.task).await;
    f.h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".to_string(), ProtoGrantMode::Allow));
    f.h.risk.computer_internal.store(true, Ordering::SeqCst);
    let mut req = f.seed.request();
    req.tool_ref = RUN_JOB.into();
    req.destination = COMPUTER_DESTINATION.into();
    req.arguments = job_args().to_string().into_bytes();
    req.credential_handle = String::new();
    req.unattended = true;
    let out = f.propose(req).await;
    assert_ne!(out.outcome, ProtoOutcome::Block as i32, "{out:?}");
    assert_ne!(out.reason, UNATTENDED_HIGH_RISK, "{out:?}");
    f.seed.cleanup().await;
}

fn every_test_actions() -> Vec<String> {
    [
        "fetch",
        "create_issue",
        "lookup",
        "run_job",
        "exec",
        "start_program",
    ]
    .map(String::from)
    .to_vec()
}
