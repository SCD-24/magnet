//! The durable record of the programs an agent started (`computer.vm_program`): an executed
//! `start_program` writes it, an executed `stop_program` removes it, a cold boot keeps it, and the
//! program sweep removes it once the program exited with status 0.

use computer_runtime::config::IdleTimers;
use computer_runtime::execute::Decision;
use computer_runtime::vm_programs::{VmProgram, VmProgramStore};
use serde_json::{json, Value};

use crate::common::actions::{decision, env, run_tool, run_tool_decided, Env, TASK};
use crate::common::{shared, Fixture, AGENT, T0, USER};

/// Timers no idle tick of these tests reaches.
const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

/// Makes the fake daemon answer an input with an error of its own.
const ANSWERS_FAILED: &str = "agent_input_answer";

fn web_args() -> Value {
    json!({ "name": "web", "command": "python3 -m http.server", "desktop": true,
            "keep_awake_minutes": 30 })
}

async fn rows(e: &Env<Fixture>) -> Vec<VmProgram> {
    let vm = &e.f.store.rows()[0];
    e.vm_programs.list_programs(vm).await.unwrap()
}

#[tokio::test]
async fn an_executed_start_records_its_exact_arguments() {
    let e = env();
    run_tool(&e, "computer@1:start_program", web_args())
        .await
        .unwrap();
    let rows = rows(&e).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    let row = &rows[0];
    assert_eq!(
        (
            row.agent_id.as_str(),
            row.user_id.as_str(),
            row.name.as_str()
        ),
        (AGENT, USER, "web")
    );
    assert_eq!(row.command, "python3 -m http.server");
    assert!(row.desktop);
    assert_eq!(row.keep_awake_minutes, Some(30));
    assert_eq!(row.args, web_args());
    assert_eq!(row.started_by_task_id, TASK);
    assert!(row.decision_id.as_deref().is_some_and(|d| !d.is_empty()));
    assert_eq!((row.restart_count, row.restarts_window_start), (0, None));
}

/// The reason the Policy Guard writes on an agent's own restart of a program in a continuation.
const RESTART_CONTINUATION: &str = "restart_continuation";

async fn start_web_as(e: &Env<Fixture>, reason: Option<&str>) {
    let decision = Decision {
        reason: reason.map(str::to_string),
        ..decision()
    };
    run_tool_decided(e, "computer@1:start_program", web_args(), decision)
        .await
        .unwrap();
}

#[tokio::test]
async fn only_a_restart_continuation_start_counts_against_the_restart_cap() {
    let e = env();
    start_web_as(&e, None).await;
    start_web_as(&e, Some("allowed")).await;
    let row = &rows(&e).await[0];
    assert_eq!((row.restart_count, row.restarts_window_start), (0, None));

    start_web_as(&e, Some(RESTART_CONTINUATION)).await;
    let row = &rows(&e).await[0];
    assert_eq!(
        (row.restart_count, row.restarts_window_start),
        (1, Some(T0))
    );
    start_web_as(&e, Some(RESTART_CONTINUATION)).await;
    assert_eq!(rows(&e).await[0].restart_count, 2);
}

#[tokio::test]
async fn a_first_continuation_start_without_a_row_counts_nothing_and_still_runs() {
    let e = env();
    start_web_as(&e, Some(RESTART_CONTINUATION)).await;
    let row = &rows(&e).await[0];
    assert_eq!((row.restart_count, row.restarts_window_start), (0, None));
}

#[tokio::test]
async fn a_start_the_daemon_failed_or_the_runtime_refused_records_nothing() {
    let e = env();
    e.desktops.fail_on(ANSWERS_FAILED);
    let failed = run_tool(&e, "computer@1:start_program", web_args()).await;
    assert!(failed.is_err());
    assert_eq!(rows(&e).await, []);

    e.desktops.succeed_on(ANSWERS_FAILED);
    e.programs.set_should_stop(AGENT, true);
    let refused = run_tool(&e, "computer@1:start_program", web_args()).await;
    assert!(refused.is_err());
    assert_eq!(rows(&e).await, []);
}

#[tokio::test]
async fn an_executed_stop_forgets_the_program() {
    let e = env();
    run_tool(&e, "computer@1:start_program", web_args())
        .await
        .unwrap();
    run_tool(&e, "computer@1:stop_program", json!({ "name": "web" }))
        .await
        .unwrap();
    assert_eq!(rows(&e).await, []);
}

#[tokio::test]
async fn a_failed_stop_keeps_the_program() {
    let e = env();
    run_tool(&e, "computer@1:start_program", web_args())
        .await
        .unwrap();
    e.desktops.fail_on(ANSWERS_FAILED);
    let failed = run_tool(&e, "computer@1:stop_program", json!({ "name": "web" })).await;
    assert!(failed.is_err());
    assert_eq!(rows(&e).await.len(), 1);
}

#[tokio::test]
async fn a_cold_boot_keeps_the_record() {
    let e = env();
    run_tool(&e, "computer@1:start_program", web_args())
        .await
        .unwrap();
    let vm = e.lifecycle.reset(&shared(USER)).await.unwrap();
    e.lifecycle.programs_replayed(&vm.id).await;
    assert_eq!(rows(&e).await.len(), 1, "the program record stays");
}

#[tokio::test]
async fn the_sweep_forgets_a_program_that_exited_0_and_keeps_one_that_failed() {
    let e = env();
    for name in ["web", "api", "job"] {
        let args = json!({ "name": name, "command": "serve" });
        run_tool(&e, "computer@1:start_program", args)
            .await
            .unwrap();
    }
    let vm_id = e.f.store.rows()[0].id.clone();
    e.desktops.end_program(&vm_id, AGENT, "web", 0, "success");
    e.desktops.end_program(&vm_id, AGENT, "api", 1, "exit-code");
    e.desktops.end_program(&vm_id, AGENT, "job", 15, "signal");
    e.lifecycle.idle_tick(&TIMERS).await;
    let names: Vec<String> = rows(&e).await.into_iter().map(|r| r.name).collect();
    assert_eq!(names, ["api", "job"]);
}
