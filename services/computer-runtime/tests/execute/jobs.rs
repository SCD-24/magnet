//! `run_job` on the action path: it is tracked like a start (owner row, keep-awake time past its
//! minutes) but never recorded for a replay nor counted as a restart; minutes above the
//! deployment's maximum and a VM off the target image refuse it before the claim.

use super::*;
use common::actions::{run_tool, run_tool_decided, signed_request, Call, Env, TASK};
use computer_runtime::config::KeepAwakeLimits;
use computer_runtime::control::LockStore;
use computer_runtime::keep_awake::{KeepAwakeRow, MemKeepAwake};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::vm_programs::VmProgramStore;
use serde_json::{json, Value};
use tonic::Status;

const RUN_JOB: &str = "computer@1:run_job";
const EXEC: &str = "computer@1:exec";
const START: &str = "computer@1:start_program";
/// The image version a deploy moved the target to, after the VM booted from `common::IMAGE`.
const TARGET: &str = "img-2";
/// What the fake daemon answers to a `run_job` (`FAKE_JOB_RESULT`).
const JOB_RESULT: &[u8] = br#"{"name":"web","running":true,"job":true,"minutes":30}"#;
/// Seconds a job's keep-awake row holds past its minutes.
const HOLD_MARGIN_S: i64 = 120;

fn job_args(minutes: i64) -> Value {
    json!({ "name": "web", "command": "make build", "minutes": minutes })
}

/// An action `Env` with `limits`, and the store of its keep-awake rows.
fn job_env(limits: KeepAwakeLimits) -> (Env<Fixture>, Arc<MemKeepAwake>) {
    let mut e = env();
    let store = e.f.store.clone();
    let rows = Arc::new(MemKeepAwake::new(store.clone()));
    let clock = e.f.clock.clone();
    let lifecycle = Lifecycle::new(
        store.clone(),
        e.f.driver.clone(),
        clock,
        common::IMAGE.into(),
    )
    .with_settings(store)
    .with_desktops(e.desktops.clone())
    .with_locks(e.locks.clone() as Arc<dyn LockStore>)
    .with_actions(e.actions.clone() as Arc<dyn ActionStore>)
    .with_programs(e.programs.clone())
    .with_vm_programs(e.vm_programs.clone())
    .with_keep_awake(rows.clone())
    .with_keep_awake_limits(limits);
    e.lifecycle = Arc::new(lifecycle);
    (e, rows)
}

fn default_env() -> (Env<Fixture>, Arc<MemKeepAwake>) {
    job_env(KeepAwakeLimits::default())
}

/// Runs `tool` with `args` under a decision of its own; the error and that decision's id.
async fn refused(e: &Env<Fixture>, tool: &str, args: Value) -> (Status, String) {
    let decision_id = ulid::Ulid::generate().to_string();
    e.actions.add_decision(USER, &decision_id, decision());
    let input = input_of(tool, &args).unwrap();
    let call = Call {
        decision_id: decision_id.clone(),
        tool_ref: tool.into(),
        arguments: args,
        ..Call::click()
    };
    let req = signed_request(&call);
    let err = e.lifecycle.execute_action(&req, &input).await.unwrap_err();
    (err, decision_id)
}

#[tokio::test]
async fn a_run_job_reaches_the_daemon_with_its_five_args_and_records_an_owner_row() {
    let (e, _) = default_env();
    let outcome = run_tool(&e, RUN_JOB, job_args(30)).await.unwrap();
    let Outcome::Executed(output) = outcome else {
        panic!("not executed: {outcome:?}");
    };
    assert_eq!(output.result, JOB_RESULT);
    let inputs = e.desktops.inputs();
    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0].kind, "run_job");
    assert_eq!(inputs[0].args, ["web", "make build", "30", "", ""]);
    assert!(e.desktops.calls().iter().any(|c| c.op == "ensure"));
    let owners = e.programs.rows();
    assert_eq!(owners.len(), 1);
    assert_eq!(owners[0].agent_id, AGENT);
    let now = e.f.clock.now_secs();
    assert!(!owners[0].start_in_flight(now), "an answered start ended");
}

#[tokio::test]
async fn a_run_job_holds_the_vm_awake_until_past_its_minutes() {
    let (e, rows) = default_env();
    run_tool(&e, RUN_JOB, job_args(5)).await.unwrap();
    let expected = KeepAwakeRow {
        vm_id: e.f.store.rows().remove(0).id,
        agent_id: AGENT.into(),
        user_id: USER.into(),
        name: "web".into(),
        task_id: TASK.into(),
        check_at: e.f.clock.now_secs() + 5 * 60 + HOLD_MARGIN_S,
        notified_at: 0,
        minutes: None,
        log_mark: None,
        auto_renewals: 0,
    };
    assert_eq!(rows.rows(), [expected]);
}

#[tokio::test]
async fn a_run_job_is_never_recorded_for_replay_nor_counted_as_a_restart() {
    let (e, _) = default_env();
    run_tool(&e, RUN_JOB, job_args(30)).await.unwrap();
    let vm = e.f.store.rows().remove(0);
    assert_eq!(e.vm_programs.list_programs(&vm).await.unwrap(), []);

    // With a recorded program of the same name, a job decided as a continuation restart would
    // bump that program's restart count if it were counted.
    let start = json!({ "name": "web", "command": "python3 -m http.server" });
    run_tool(&e, START, start).await.unwrap();
    let restart = Decision {
        superseded: false,
        reason: Some("restart_continuation".into()),
    };
    run_tool_decided(&e, RUN_JOB, job_args(30), restart)
        .await
        .unwrap();
    let recorded = e.vm_programs.list_programs(&vm).await.unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].command, "python3 -m http.server");
    assert_eq!(recorded[0].restart_count, 0);
}

#[tokio::test]
async fn minutes_above_the_configured_maximum_are_refused_and_consume_nothing() {
    let limits = KeepAwakeLimits {
        run_job_max_minutes: 10,
        ..KeepAwakeLimits::default()
    };
    let (e, rows) = job_env(limits);
    let (err, decision_id) = refused(&e, RUN_JOB, job_args(11)).await;
    assert_eq!(
        (err.code(), err.message()),
        (Code::InvalidArgument, "run_job_minutes_out_of_range")
    );
    assert_eq!(e.actions.status_of(&decision_id), None, "decision unused");
    assert_eq!(e.actions.events().len(), 0, "a refusal is not audited");
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(e.f.store.rows().len(), 0, "no VM was woken");
    assert_eq!((e.programs.rows().len(), rows.rows().len()), (0, 0));
    run_tool(&e, RUN_JOB, job_args(10)).await.unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn during_a_user_hold_a_run_job_is_refused_like_a_start_program() {
    let (e, rows) = default_env();
    run(&e, &request()).await.unwrap();
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    let start = json!({ "name": "api", "command": "python3 -m http.server" });
    for (tool, args) in [(START, start), (RUN_JOB, job_args(30))] {
        let err = run_tool(&e, tool, args).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, "control_held_by_user"),
            "{tool}"
        );
    }
    assert_eq!(refusal(&e), ["control_held_by_user"; 2]);
    assert_eq!(e.desktops.inputs().len(), 1, "only the click ran");
    assert_eq!((e.programs.rows().len(), rows.rows().len()), (0, 0));
}

#[tokio::test]
async fn off_the_target_image_a_run_job_and_an_exec_with_options_are_refused_before_the_claim() {
    let (mut e, _) = default_env();
    run(&e, &request()).await.unwrap();
    // The same stores and VM, now behind a lifecycle whose target image moved on.
    e.lifecycle = Arc::new(
        Lifecycle::new(
            e.f.store.clone(),
            e.f.driver.clone(),
            e.f.clock.clone(),
            TARGET.into(),
        )
        .with_settings(e.f.store.clone())
        .with_desktops(e.desktops.clone())
        .with_locks(e.locks.clone() as Arc<dyn LockStore>)
        .with_actions(e.actions.clone() as Arc<dyn ActionStore>)
        .with_programs(e.programs.clone()),
    );
    let events = e.actions.events().len();
    let options = json!({ "command": "ls", "timeout_s": 10, "cwd": "~/app" });
    for (tool, args) in [(RUN_JOB, job_args(30)), (EXEC, options)] {
        let (err, decision_id) = refused(&e, tool, args).await;
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, "vm_image_outdated"),
            "{tool}"
        );
        assert_eq!(e.actions.status_of(&decision_id), None, "decision unused");
    }
    assert_eq!(e.actions.events().len(), events, "a refusal is not audited");
    assert_eq!(e.programs.rows().len(), 0);
    let plain = json!({ "command": "ls", "timeout_s": 10 });
    run_tool(&e, EXEC, plain).await.unwrap();
    let kinds: Vec<String> = e.desktops.inputs().into_iter().map(|i| i.kind).collect();
    assert_eq!(kinds, ["click", "exec"]);
}

#[tokio::test]
async fn a_run_job_the_daemon_refused_drops_its_owner_row_and_holds_nothing() {
    let (e, rows) = default_env();
    e.desktops.fail_on("agent_input_answer");
    let err = run_tool(&e, RUN_JOB, job_args(30)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(e.programs.rows().len(), 0, "no job runs, so no owner");
    assert_eq!(rows.rows(), []);
    assert_eq!(e.desktops.running_programs(AGENT), [] as [&str; 0]);
}
