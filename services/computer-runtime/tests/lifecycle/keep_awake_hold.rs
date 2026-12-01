//! The idle loop's keep-awake hold: a running program with a check time keeps its RUNNING VM awake
//! until the check, the check is asked once with a `computer.keep_awake_check_due` event when its
//! owner has no unfinished task, and a check left unanswered for the grace time ends the hold.

use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::{IdleTimers, KeepAwakeLimits};
use computer_runtime::execute::Outcome;
use computer_runtime::keep_awake::{KeepAwakeRow, KeepAwakeStore, MemKeepAwake};
use computer_runtime::machine::VmState;
use serde_json::{json, Value};

use crate::common::actions::{run_tool, Env, TASK};
use crate::common::{Fixture, AGENT, USER};
use crate::keep_awake_actions::keep_awake_env;

/// A second agent of `USER`.
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const START: &str = "computer@1:start_program";
const KEEP: &str = "computer@1:keep_program_awake";
const STOP: &str = "computer@1:stop_program";
/// The keep-awake minutes of `web`; its check comes long after the idle timer runs out.
const MINUTES: i64 = 30;
const SECS_PER_MINUTE: i64 = 60;
const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

/// An env in which `AGENT` started `web` with [`MINUTES`], and when its check is due.
async fn started() -> (Env<Fixture>, Arc<MemKeepAwake>, i64) {
    let (e, rows) = keep_awake_env();
    start(&e, "web", Some(MINUTES)).await;
    let check_at = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    (e, rows, check_at)
}

async fn start(e: &Env<Fixture>, name: &str, minutes: Option<i64>) {
    let mut args = json!({ "name": name, "command": "python3 -m http.server" });
    if let Some(m) = minutes {
        args["keep_awake_minutes"] = json!(m);
    }
    run_tool(e, START, args).await.unwrap();
}

async fn keep(e: &Env<Fixture>, name: &str, minutes: i64) -> Value {
    let kept = run_tool(e, KEEP, json!({ "name": name, "minutes": minutes }));
    let Outcome::Executed(output) = kept.await.unwrap() else {
        panic!("not executed");
    };
    serde_json::from_slice(&output.result).unwrap()
}

async fn tick(e: &Env<Fixture>) -> usize {
    e.lifecycle.idle_tick(&TIMERS).await
}

fn advance_to(e: &Env<Fixture>, at: i64) {
    e.f.clock.advance(at - e.f.clock.now_secs());
}

fn state_of(e: &Env<Fixture>) -> VmState {
    e.f.store.rows()[0].state
}

fn grace() -> i64 {
    KeepAwakeLimits::default().grace_secs
}

/// `AGENT`'s `web` row on the VM with check time `check_at`, asked at `notified_at`.
fn web_row(e: &Env<Fixture>, check_at: i64, notified_at: i64) -> KeepAwakeRow {
    KeepAwakeRow {
        vm_id: e.f.store.rows()[0].id.clone(),
        agent_id: AGENT.into(),
        user_id: USER.into(),
        name: "web".into(),
        task_id: TASK.into(),
        check_at,
        notified_at,
        minutes: Some(MINUTES),
        log_mark: None,
        auto_renewals: 0,
    }
}

#[tokio::test]
async fn a_keep_awake_program_holds_its_idle_vm_until_its_check_time() {
    let (e, rows, check_at) = started().await;
    advance_to(&e, check_at - 1);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    assert_eq!(rows.events(), []);
}

#[tokio::test]
async fn a_due_check_is_asked_once_even_on_a_vm_in_use() {
    let (e, rows, check_at) = started().await;
    advance_to(&e, check_at - 1);
    start(&e, "api", None).await;
    advance_to(&e, check_at);
    tick(&e).await;
    assert_eq!(rows.events(), [web_row(&e, check_at, check_at)]);
    tick(&e).await;
    e.f.clock.advance(1);
    tick(&e).await;
    assert_eq!(rows.events().len(), 1, "a check is asked once");
}

#[tokio::test]
async fn an_unfinished_task_defers_the_check_until_it_is_done() {
    let (e, rows, check_at) = started().await;
    e.programs.set_unfinished(AGENT, true);
    advance_to(&e, check_at + 2 * grace());
    assert_eq!(tick(&e).await, 0);
    assert_eq!(rows.events(), []);

    e.programs.set_unfinished(AGENT, false);
    assert_eq!(tick(&e).await, 0, "held through the grace time");
    let now = e.f.clock.now_secs();
    assert_eq!(rows.events(), [web_row(&e, check_at, now)]);
}

#[tokio::test]
async fn an_unanswered_check_ends_the_hold_when_the_grace_time_has_passed() {
    let (e, _, check_at) = started().await;
    advance_to(&e, check_at);
    tick(&e).await;
    advance_to(&e, check_at + grace() - 1);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    e.f.clock.advance(1);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn keeping_awake_inside_the_grace_time_renews_the_hold() {
    let (e, rows, check_at) = started().await;
    advance_to(&e, check_at);
    tick(&e).await;
    e.f.clock.advance(grace() / 2);
    let renewed = e.f.clock.now_secs() + 2 * MINUTES * SECS_PER_MINUTE;
    let answer = keep(&e, "web", 2 * MINUTES).await;
    assert_eq!(answer["check_at"], json!(renewed));
    let kept = KeepAwakeRow {
        minutes: Some(2 * MINUTES),
        ..web_row(&e, renewed, 0)
    };
    assert_eq!(rows.rows(), [kept], "notified cleared");

    advance_to(&e, check_at + grace() + TIMERS.pause_after);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_stopped_program_holds_nothing_and_its_vm_pauses_on_the_normal_timer() {
    let (e, rows, _) = started().await;
    run_tool(&e, STOP, json!({ "name": "web" })).await.unwrap();
    assert_eq!(rows.rows(), []);
    e.f.clock.advance(TIMERS.pause_after - 1);
    assert_eq!(tick(&e).await, 0);
    e.f.clock.advance(1);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn a_program_that_exits_by_itself_loses_its_row_at_the_next_scan() {
    let (e, rows, _) = started().await;
    start(&e, "api", None).await;
    e.desktops.exit_programs(AGENT);
    let vm_id = e.f.store.rows()[0].id.clone();
    e.desktops.run_program(&vm_id, AGENT, "api");
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
    assert_eq!(rows.rows(), []);
}

#[tokio::test]
async fn a_stop_due_owner_with_a_keep_awake_row_neither_holds_nor_is_asked() {
    let (e, rows, check_at) = started().await;
    e.programs.set_should_stop(AGENT, true);
    e.desktops.fail_on("stop_programs");
    advance_to(&e, check_at);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
    assert_eq!((rows.rows().len(), rows.events()), (1, vec![]));
}

#[tokio::test]
async fn a_failed_event_write_leaves_the_check_unasked_for_the_next_scan() {
    let (e, rows, check_at) = started().await;
    rows.fail_events(true);
    advance_to(&e, check_at);
    assert_eq!(tick(&e).await, 0, "an unasked check holds");
    assert_eq!(rows.rows(), [web_row(&e, check_at, 0)]);
    rows.fail_events(false);
    tick(&e).await;
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_daemon_that_does_not_answer_holds_for_the_scan_and_asks_nothing() {
    let (e, rows, check_at) = started().await;
    advance_to(&e, check_at);
    e.desktops.fail_on("running_program_names");
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    assert_eq!((rows.rows().len(), rows.events()), (1, vec![]));
    e.desktops.succeed_on("running_program_names");
    tick(&e).await;
    assert_eq!(rows.events().len(), 1);
}

#[tokio::test]
async fn a_keep_awake_read_that_fails_neither_freezes_the_vm_nor_stops_its_programs() {
    let (e, rows, _) = started().await;
    e.f.clock.advance(TIMERS.pause_after);
    rows.fail_rows(true);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    assert_eq!(e.desktops.running_programs(AGENT), ["web"]);
}

#[tokio::test]
async fn another_agents_or_tenants_row_holds_nothing() {
    let (e, rows) = keep_awake_env();
    start(&e, "web", None).await;
    let far = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    let theirs = KeepAwakeRow {
        agent_id: OTHER_AGENT.into(),
        ..web_row(&e, far, 0)
    };
    let other_tenant = KeepAwakeRow {
        user_id: ulid::Ulid::generate().to_string(),
        ..web_row(&e, far, 0)
    };
    rows.put_keep_awake(&theirs).await.unwrap();
    rows.put_keep_awake(&other_tenant).await.unwrap();
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
    assert_eq!(rows.events(), []);
}
