//! Keep-awake check times from the action path: a `start_program` with `keep_awake_minutes` and a
//! `keep_program_awake` write them, a `stop_program` and the removal of owner rows clear them, and
//! minutes outside the deployment's limits are refused before the daemon is asked.

use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::{IdleTimers, KeepAwakeLimits};
use computer_runtime::control::LockStore;
use computer_runtime::desktop::ProgramDriver;
use computer_runtime::execute::{input_of, ActionStore, Outcome};
use computer_runtime::keep_awake::{KeepAwakeRow, KeepAwakeStore, MemKeepAwake};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::store::VmRow;
use serde_json::{json, Value};
use tonic::{Code, Status};

use crate::common::actions::{decision, env, run_tool, signed_request, Call, Env, TASK};
use crate::common::{shared, Fixture, AGENT, IMAGE, USER};

/// A second agent of `USER`.
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const START: &str = "computer@1:start_program";
const KEEP: &str = "computer@1:keep_program_awake";
const STOP: &str = "computer@1:stop_program";
const OUT_OF_RANGE: &str = "keep_awake_minutes_out_of_range";
const SECS_PER_MINUTE: i64 = 60;
/// Timers whose pause comes before any keep-awake time.
const TIMERS: IdleTimers = IdleTimers {
    pause_after: 60,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

/// An action `Env` whose lifecycle records keep-awake rows in the returned store.
pub(crate) fn keep_awake_env() -> (Env<Fixture>, Arc<MemKeepAwake>) {
    keep_awake_env_with(KeepAwakeLimits::default())
}

/// Like [`keep_awake_env`], with `limits`.
pub(crate) fn keep_awake_env_with(limits: KeepAwakeLimits) -> (Env<Fixture>, Arc<MemKeepAwake>) {
    let mut e = env();
    let store = e.f.store.clone();
    let rows = Arc::new(MemKeepAwake::new(store.clone()));
    let clock = e.f.clock.clone();
    let lifecycle = Lifecycle::new(store.clone(), e.f.driver.clone(), clock, IMAGE.into())
        .with_settings(store)
        .with_desktops(e.desktops.clone())
        .with_locks(e.locks.clone() as Arc<dyn LockStore>)
        .with_actions(e.actions.clone() as Arc<dyn ActionStore>)
        .with_programs(e.programs.clone())
        .with_keep_awake(rows.clone())
        .with_keep_awake_limits(limits);
    e.lifecycle = Arc::new(lifecycle);
    (e, rows)
}

#[allow(clippy::result_large_err)]
async fn start(e: &Env<Fixture>, name: &str, minutes: Option<i64>) -> Result<Outcome, Status> {
    let mut args = json!({ "name": name, "command": "python3 -m http.server" });
    if let Some(m) = minutes {
        args["keep_awake_minutes"] = json!(m);
    }
    run_tool(e, START, args).await
}

#[allow(clippy::result_large_err)]
async fn keep(e: &Env<Fixture>, name: &str, minutes: i64) -> Result<Outcome, Status> {
    run_tool(e, KEEP, json!({ "name": name, "minutes": minutes })).await
}

async fn stop(e: &Env<Fixture>, name: &str) {
    run_tool(e, STOP, json!({ "name": name })).await.unwrap();
}

fn result_of(outcome: Outcome) -> Value {
    let Outcome::Executed(output) = outcome else {
        panic!("not executed: {outcome:?}");
    };
    serde_json::from_slice(&output.result).unwrap()
}

fn vm(e: &Env<Fixture>) -> VmRow {
    e.f.store.rows().remove(0)
}

fn row(e: &Env<Fixture>, agent_id: &str, name: &str, check_at: i64) -> KeepAwakeRow {
    KeepAwakeRow {
        vm_id: vm(e).id,
        agent_id: agent_id.into(),
        user_id: USER.into(),
        name: name.into(),
        task_id: TASK.into(),
        check_at,
        notified_at: 0,
        minutes: None,
        log_mark: None,
        auto_renewals: 0,
    }
}

/// `row` as an explicit start or renewal of `minutes` leaves it.
fn chosen(row: KeepAwakeRow, minutes: i64) -> KeepAwakeRow {
    KeepAwakeRow {
        minutes: Some(minutes),
        ..row
    }
}

fn due_in(e: &Env<Fixture>, minutes: i64) -> i64 {
    e.f.clock.now_secs() + minutes * SECS_PER_MINUTE
}

#[tokio::test]
async fn a_start_with_keep_awake_minutes_records_its_check_time() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    assert_eq!(
        rows.rows(),
        [chosen(row(&e, AGENT, "web", due_in(&e, 30)), 30)]
    );
    start(&e, "api", None).await.unwrap();
    assert_eq!(rows.rows().len(), 1, "a start without minutes records none");
}

#[tokio::test]
async fn a_start_the_daemon_answered_with_an_error_records_no_check_time() {
    let (e, rows) = keep_awake_env();
    e.desktops.fail_on("agent_input_answer");
    assert!(start(&e, "web", Some(30)).await.is_err());
    assert_eq!(rows.rows(), []);
}

/// Each refusal uses a decision of its own and must leave it unused, unaudited and unsent.
async fn assert_refused(e: &Env<Fixture>, tool: &str, args: Value) {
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
    let refused = e.lifecycle.execute_action(&req, &input).await.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::InvalidArgument, OUT_OF_RANGE)
    );
    assert_eq!(e.actions.status_of(&decision_id), None, "decision unused");
}

#[tokio::test]
async fn minutes_outside_the_limits_are_refused_before_the_daemon_is_called() {
    let (e, rows) = keep_awake_env();
    let limits = KeepAwakeLimits::default();
    for minutes in [limits.min_minutes - 1, limits.max_minutes + 1] {
        let start = json!({ "name": "web", "command": "true", "keep_awake_minutes": minutes });
        assert_refused(&e, START, start).await;
        assert_refused(&e, KEEP, json!({ "name": "web", "minutes": minutes })).await;
    }
    assert_eq!(e.desktops.calls().len(), 0, "the daemon was never asked");
    assert_eq!(e.actions.events().len(), 0, "a refusal is not audited");
    assert_eq!((rows.rows(), e.programs.rows()), (vec![], vec![]));
    start(&e, "web", Some(limits.max_minutes)).await.unwrap();
    keep(&e, "web", limits.min_minutes).await.unwrap();
}

#[tokio::test]
async fn keeping_a_running_program_awake_renews_its_check_and_answers_the_new_time() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    e.f.clock.advance(30 * 60);
    let asked = rows.rows().remove(0);
    assert!(rows
        .mark_check_due(&asked, e.f.clock.now_secs())
        .await
        .unwrap());

    let answer = result_of(keep(&e, "web", 60).await.unwrap());
    let check_at = due_in(&e, 60);
    assert_eq!(
        answer,
        json!({ "name": "web", "running": true, "check_at": check_at })
    );
    assert_eq!(
        rows.rows(),
        [chosen(row(&e, AGENT, "web", check_at), 60)],
        "notified cleared"
    );
}

#[tokio::test]
async fn keeping_awake_a_program_started_without_minutes_records_it() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", None).await.unwrap();
    keep(&e, "web", 20).await.unwrap();
    let kept = chosen(row(&e, AGENT, "web", due_in(&e, 20)), 20);
    assert_eq!(rows.rows(), [kept]);
}

#[tokio::test]
async fn keeping_awake_a_program_that_ended_drops_its_row() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    assert_eq!(rows.rows().len(), 1);
    e.desktops.exit_programs(AGENT);
    let answer = result_of(keep(&e, "web", 30).await.unwrap());
    assert_eq!(answer, json!({ "name": "web", "running": false }));
    assert_eq!(rows.rows(), []);
}

/// Only the calling agent's row on its own VM changes, even when another agent runs a program of
/// the same name there.
#[tokio::test]
async fn an_agent_renews_and_clears_only_its_own_rows() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", None).await.unwrap();
    let theirs = row(&e, OTHER_AGENT, "web", 1);
    rows.put_keep_awake(&theirs).await.unwrap();
    e.desktops.run_program(&vm(&e).id, OTHER_AGENT, "web");
    e.desktops.exit_programs(AGENT);

    keep(&e, "web", 30).await.unwrap();
    let only_theirs = std::slice::from_ref(&theirs);
    assert_eq!(rows.rows(), only_theirs, "AGENT's web is not running");
    e.desktops.run_program(&vm(&e).id, AGENT, "web");
    keep(&e, "web", 30).await.unwrap();
    assert_eq!(rows.rows().len(), 2);
    stop(&e, "web").await;
    assert_eq!(rows.rows(), [theirs]);
}

#[tokio::test]
async fn a_stop_drops_the_row_of_that_program_only() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    start(&e, "api", Some(30)).await.unwrap();
    stop(&e, "web").await;
    let api = chosen(row(&e, AGENT, "api", due_in(&e, 30)), 30);
    assert_eq!(rows.rows(), [api]);
}

#[tokio::test]
async fn a_failed_row_write_does_not_fail_the_action() {
    let (e, rows) = keep_awake_env();
    rows.fail_writes(true);
    start(&e, "web", Some(30)).await.unwrap();
    let answer = result_of(keep(&e, "web", 30).await.unwrap());
    assert_eq!(
        answer,
        json!({ "name": "web", "running": true }),
        "no time was kept"
    );
    stop(&e, "web").await;
    assert_eq!(e.desktops.running_programs(AGENT), Vec::<String>::new());
}

#[tokio::test]
async fn forgetting_an_owner_whose_programs_ended_drops_its_rows() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    assert_eq!(rows.rows().len(), 1);
    e.desktops.exit_programs(AGENT);
    e.programs.set_unfinished(AGENT, true);
    e.f.clock.advance(TIMERS.pause_after);
    e.lifecycle.idle_tick(&TIMERS).await;
    assert_eq!((e.programs.rows(), rows.rows()), (vec![], vec![]));
}

#[tokio::test]
async fn stopping_a_due_owner_drops_its_rows() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    assert_eq!(rows.rows().len(), 1);
    e.programs.set_should_stop(AGENT, true);
    e.lifecycle.idle_tick(&TIMERS).await;
    assert_eq!(e.desktops.running_programs(AGENT), Vec::<String>::new());
    assert_eq!((e.programs.rows(), rows.rows()), (vec![], vec![]));
}

#[tokio::test]
async fn a_cold_boot_drops_the_rows_of_the_vm() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(30)).await.unwrap();
    assert_eq!(rows.rows().len(), 1);
    e.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(rows.rows(), []);
}

#[tokio::test]
async fn the_fake_daemon_lists_the_names_running_on_one_vm() {
    let (e, _) = keep_awake_env();
    start(&e, "web", None).await.unwrap();
    start(&e, "api", None).await.unwrap();
    e.desktops.run_program("another-vm", AGENT, "db");
    let spec = vm(&e).spec();
    let names = e.desktops.running_program_names(&spec, AGENT);
    assert_eq!(names.await.unwrap(), ["api", "web"]);
    e.desktops.fail_on("running_program_names");
    assert!(e
        .desktops
        .running_program_names(&spec, AGENT)
        .await
        .is_err());
}
