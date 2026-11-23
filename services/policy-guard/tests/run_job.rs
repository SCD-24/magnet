//! The `computer` tool's `run_job` action, a bounded background command seeded `write-reversible`:
//! the Guard allows it on `internal:computer` without the intent judge, attended or unattended and
//! with `net: "registries"`, and the user holding control blocks it like any other display action.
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

/// The `run_job` tool reference the runtime proposes.
const RUN_JOB: &str = "computer@1:run_job";

/// The catalogue's only destination of the `computer` tool.
const COMPUTER_DESTINATION: &str = "internal:computer";

/// The reason the Guard refuses a high-risk action of an unattended task.
const UNATTENDED_HIGH_RISK: &str = "unattended_high_risk";

/// A `run_job` without network options.
fn job_args() -> Value {
    json!({"name": "build", "command": "cargo test", "minutes": 30})
}

/// A `run_job` that installs from the package registries in a folder of the home.
fn registry_job_args() -> Value {
    json!({"name": "build", "command": "cargo test", "minutes": 30,
           "net": "registries", "cwd": "~/project"})
}

/// The agent's `allow` grant of the `computer` tool.
fn allow_grant() -> Grant {
    Grant {
        mode: GrantMode::Allow,
        limits: json!({}),
        actions: Some(every_test_actions()),
    }
}

/// A granted, untainted, normal-mode call of `tool_ref` on `internal:computer`.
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

/// The stages' result for `ctx` with both gates enforcing.
fn stages(ctx: &EvalCtx<'_>) -> Stage {
    run_stages(GateMode::Enforce, GateMode::Enforce, ctx)
}

/// The stages' result for `run_job` with `args`, attended or not.
fn run_job_stage(args: &Value, unattended: bool) -> Stage {
    let grant = allow_grant();
    let domains = [COMPUTER_DESTINATION.to_string()];
    let base = ctx(RUN_JOB, RiskClass::WriteReversible, args, &grant, &domains);
    stages(&EvalCtx { unattended, ..base })
}

/// Asserts `stage` is a final ALLOW that skips the judge and is not the unattended refusal.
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

/// Deliberately narrowed: the Guard never reads a tool's risk class from the DB (it arrives over
/// gRPC through `ToolRisk`, faked here as `write-reversible`, what the registry serves for
/// `run_job`). The seeded class is covered by the seed-equality DB test
/// (`packages/db` `first-party-tools.db.test.ts`), `first-party-tool-schemas.test.ts` and
/// migration 0174, not here. This proves only that a `computer`-granted `run_job` proposed for a
/// task stored `unattended = true` is not blocked (DB-gated on `DATABASE_URL`).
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

/// Every action name these tests propose: a grant without an action list covers none (#830).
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
