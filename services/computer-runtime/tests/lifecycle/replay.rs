//! Programs started again after a cold boot: every recorded program of the VM comes back without a
//! new decision, at most `RESTART_CAP` times per window, its keep-awake time with it, and each agent
//! gets one `computer.programs_restored` event. A warm resume replays nothing: its programs never
//! died.

use std::sync::Arc;
use std::time::Duration;

use computer_runtime::clock::Clock;
use computer_runtime::driver::VmDriver;
use computer_runtime::keep_awake::KeepAwakeStore;
use computer_runtime::settings::Change;
use computer_runtime::vm_programs::{VmProgramStore, PROGRAMS_RESTORED_EVENT, RESTART_CAP};
use serde_json::{json, Value};

use crate::common::actions::{env, run_tool, Env, OTHER_USER, TASK};
use crate::common::{shared, Fixture, AGENT, USER};
use crate::keep_awake_actions::keep_awake_env;
use crate::programs::LogLines;

const START: &str = "computer@1:start_program";
const STOP: &str = "computer@1:stop_program";
const WEB: &str = "python3 -m http.server";

async fn start(e: &Env<Fixture>, args: Value) {
    run_tool(e, START, args).await.unwrap();
}

fn web() -> Value {
    json!({ "name": "web", "command": WEB })
}

/// Resets the shared VM and waits for the replay of its programs.
async fn reset(e: &Env<Fixture>) {
    let vm = e.lifecycle.reset(&shared(USER)).await.unwrap();
    e.lifecycle.programs_replayed(&vm.id).await;
}

/// The program arguments of every replay start so far, in order.
fn replayed(e: &Env<Fixture>) -> Vec<Vec<String>> {
    e.desktops.replayed_programs()
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| (*a).to_string()).collect()
}

/// The desktop daemon ops since call `from`.
fn ops_since(e: &Env<Fixture>, from: usize) -> Vec<&'static str> {
    e.desktops.calls()[from..].iter().map(|c| c.op).collect()
}

/// The `restart_count` of every recorded program of the shared VM, by name.
async fn restart_counts(e: &Env<Fixture>) -> Vec<(String, i32)> {
    let vm = e.f.store.rows().remove(0);
    let rows = e.vm_programs.list_programs(&vm).await.unwrap();
    rows.into_iter()
        .map(|r| (r.name, r.restart_count))
        .collect()
}

#[tokio::test(start_paused = true)]
async fn a_reset_starts_a_recorded_program_again_and_tracks_its_owner() {
    let e = env();
    start(&e, web()).await;
    reset(&e).await;
    assert_eq!(replayed(&e), [strings(&["web", WEB])]);
    let owners = e.programs.rows();
    assert_eq!(owners.len(), 1, "{owners:?}");
    assert_eq!(owners[0].agent_id, AGENT);
}

#[tokio::test(start_paused = true)]
async fn a_desktop_program_starts_once_the_agents_desktop_is_up() {
    let e = env();
    start(
        &e,
        json!({ "name": "gui", "command": "xterm", "desktop": true }),
    )
    .await;
    let before = e.desktops.calls().len();
    reset(&e).await;
    assert_eq!(replayed(&e), [strings(&["gui", "xterm", "desktop"])]);
    let ops: Vec<&str> = e.desktops.calls()[before..].iter().map(|c| c.op).collect();
    let ensured = ops.iter().position(|op| *op == "ensure");
    let started = ops.iter().position(|op| *op == "start_programs");
    assert!(ensured.is_some() && ensured < started, "{ops:?}");
}

#[tokio::test(start_paused = true)]
async fn past_the_cap_a_program_is_not_started_and_is_reported_failed() {
    let e = env();
    start(&e, web()).await;
    for _ in 0..RESTART_CAP {
        reset(&e).await;
    }
    start(&e, json!({ "name": "api", "command": "serve" })).await;
    let starts = replayed(&e).len();
    reset(&e).await;
    assert_eq!(replayed(&e)[starts..], [strings(&["api", "serve"])]);
    let last = e.vm_programs.events().pop().unwrap();
    assert_eq!(last.0, PROGRAMS_RESTORED_EVENT);
    assert_eq!(last.1["restored"], json!(["api"]));
    let capped = json!([{ "name": "web", "reason": "restart_cap_reached" }]);
    assert_eq!(last.1["failed"], capped);
}

#[tokio::test(start_paused = true)]
async fn a_stopped_program_stays_stopped_and_nothing_is_reported() {
    let e = env();
    start(&e, web()).await;
    run_tool(&e, STOP, json!({ "name": "web" })).await.unwrap();
    reset(&e).await;
    assert_eq!(replayed(&e), Vec::<Vec<String>>::new());
    assert_eq!(e.vm_programs.events(), []);
}

#[tokio::test(start_paused = true)]
async fn a_restored_program_gets_its_keep_awake_time_back() {
    let (e, rows) = keep_awake_env();
    start(
        &e,
        json!({ "name": "web", "command": WEB, "keep_awake_minutes": 30 }),
    )
    .await;
    reset(&e).await;
    let vm = e.f.store.rows().remove(0);
    let kept = rows.keep_awake_rows(&vm).await.unwrap();
    let names: Vec<(&str, &str)> = kept
        .iter()
        .map(|r| (r.name.as_str(), r.task_id.as_str()))
        .collect();
    assert_eq!(names, [("web", TASK)]);
    let minutes: i64 = 30;
    assert_eq!(kept[0].check_at, e.f.clock.now_secs() + minutes * 60);
}

#[tokio::test(start_paused = true)]
async fn each_agent_is_told_once_what_came_back() {
    let e = env();
    start(&e, web()).await;
    let vm = e.lifecycle.reset(&shared(USER)).await.unwrap();
    e.lifecycle.programs_replayed(&vm.id).await;
    let events = e.vm_programs.events();
    assert_eq!(events.len(), 1, "{events:?}");
    let (kind, payload) = &events[0];
    assert_eq!(kind, PROGRAMS_RESTORED_EVENT);
    let expected = json!({
        "vm_id": vm.id,
        "agent_id": AGENT,
        "restored": ["web"],
        "failed": [],
        "previous_task_id": TASK,
    });
    assert_eq!(*payload, expected);
}

#[tokio::test(start_paused = true)]
async fn a_failed_start_is_reported_with_the_daemons_reason() {
    let e = env();
    start(&e, web()).await;
    e.desktops
        .fail_program_start("web", "programs need the vsock transport");
    reset(&e).await;
    let (_, payload) = e.vm_programs.events().pop().unwrap();
    assert_eq!(payload["restored"], json!([]));
    let failed = json!([{ "name": "web", "reason": "programs need the vsock transport" }]);
    assert_eq!(payload["failed"], failed);
}

#[tokio::test(start_paused = true)]
async fn a_warm_resume_replays_nothing() {
    let e = env();
    start(&e, web()).await;
    let lifecycle = Arc::clone(&e.lifecycle);
    lifecycle.sleep(&shared(USER)).await.unwrap();
    let vm = lifecycle.ensure_running(&shared(USER)).await.unwrap();
    lifecycle.programs_replayed(&vm.id).await;
    assert_eq!(replayed(&e), Vec::<Vec<String>>::new());
    assert_eq!(e.vm_programs.events(), []);
}

/// A live start always brings up the agent's session (its account, home and `/shared` membership)
/// first; a replayed program off the desktop gets the same, with the agent's live shared access.
#[tokio::test(start_paused = true)]
async fn a_program_off_the_desktop_starts_once_the_agents_session_is_ensured() {
    let e = env();
    let change = Change {
        shared_enabled: true,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();
    start(&e, web()).await;
    let before = e.desktops.calls().len();
    reset(&e).await;
    assert_eq!(replayed(&e), [strings(&["web", WEB])]);
    let ops = ops_since(&e, before);
    let ensured = ops.iter().position(|op| *op == "ensure");
    let started = ops.iter().position(|op| *op == "start_programs");
    assert!(ensured.is_some() && ensured < started, "{ops:?}");
    let ensure = &e.desktops.calls()[before + ensured.unwrap()];
    assert!(ensure.shared_enabled, "the session gets /shared");
}

/// An agent archived, deleted or moved away has its records forgotten at the cold boot: nothing
/// starts, nothing is reported, so nothing wakes the agent to start them again.
#[tokio::test(start_paused = true)]
async fn an_agent_whose_programs_must_stop_is_forgotten_and_not_told() {
    let e = env();
    start(&e, web()).await;
    e.programs.set_should_stop(AGENT, true);
    reset(&e).await;
    assert_eq!(replayed(&e), Vec::<Vec<String>>::new());
    assert_eq!(e.vm_programs.events(), []);
    assert_eq!(restart_counts(&e).await, []);
}

/// Only a start actually tried counts against the cap: a desktop program whose desktop did not
/// come up was never started.
#[tokio::test(start_paused = true)]
async fn a_program_never_started_does_not_count_against_its_cap() {
    let e = env();
    start(
        &e,
        json!({ "name": "gui", "command": "xterm", "desktop": true }),
    )
    .await;
    e.desktops.fail_on("ensure");
    reset(&e).await;
    let (_, payload) = e.vm_programs.events().pop().unwrap();
    assert_eq!(payload["restored"], json!([]));
    assert_eq!(restart_counts(&e).await, [("gui".to_string(), 0)]);
}

/// A one-shot that exited 0 right before a reset is forgotten by the reset, not started again.
#[tokio::test(start_paused = true)]
async fn a_program_that_exited_cleanly_before_a_reset_is_not_started_again() {
    let e = env();
    start(&e, web()).await;
    let vm_id = e.f.store.rows()[0].id.clone();
    e.desktops.end_program(&vm_id, AGENT, "web", 0, "success");
    reset(&e).await;
    assert_eq!(replayed(&e), Vec::<Vec<String>>::new());
    assert_eq!(e.vm_programs.events(), []);
    assert_eq!(restart_counts(&e).await, []);
}

/// A cold boot that lands while the replay of the previous one has not run yet takes that replay
/// over: one replay, one start, one event.
#[tokio::test(start_paused = true)]
async fn a_cold_boot_during_a_replay_replays_once() {
    let e = env();
    start(&e, web()).await;
    e.lifecycle.reset(&shared(USER)).await.unwrap();
    reset(&e).await;
    assert_eq!(replayed(&e), [strings(&["web", WEB])]);
    assert_eq!(
        e.vm_programs.events().len(),
        1,
        "{:?}",
        e.vm_programs.events()
    );
}

/// After a runtime crash the reconcile fails the VMs whose VMM died; one with recorded programs is
/// booted again at once, so its programs come back without waiting for someone to use it. One
/// without stays FAILED until its next use.
#[tokio::test(start_paused = true)]
async fn a_vm_lost_in_a_crash_with_recorded_programs_boots_and_replays_them() {
    let e = env();
    start(&e, web()).await;
    let lost = e.f.store.rows().remove(0);
    let bare = e
        .lifecycle
        .ensure_running(&shared(OTHER_USER))
        .await
        .unwrap();
    for vm in [&lost, &bare] {
        e.f.driver.stop(&vm.spec()).await.unwrap();
    }
    let failed = e.lifecycle.reconcile_lost_vmms().await;
    assert_eq!(failed.len(), 2);
    e.lifecycle.recover_lost_programs(failed).await;
    e.lifecycle.programs_replayed(&lost.id).await;
    assert_eq!(replayed(&e), [strings(&["web", WEB])]);
    let state = |id: &str| {
        e.f.store
            .rows()
            .into_iter()
            .find(|r| r.id == id)
            .unwrap()
            .state
    };
    assert_eq!(state(&lost.id), computer_runtime::machine::VmState::Running);
    assert_eq!(state(&bare.id), computer_runtime::machine::VmState::Failed);
}

/// Has `name` of the shared VM end `secs` of (paused) time from now, as a program that dies would.
fn exit_after(e: &Env<Fixture>, secs: u64, name: &'static str, status: i32, result: &'static str) {
    let desktops = Arc::clone(&e.desktops);
    let vm_id = e.f.store.rows()[0].id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(secs)).await;
        desktops.end_program(&vm_id, AGENT, name, status, result);
    });
}

/// A replayed program that exits within the settle window is not restored: it is reported failed
/// with how it ended and its start counts against the cap; a program still running stays restored.
#[tokio::test(start_paused = true)]
async fn a_replayed_program_that_exits_at_once_is_reported_failed_not_restored() {
    let e = env();
    start(&e, web()).await;
    start(&e, json!({ "name": "api", "command": "serve" })).await;
    exit_after(&e, 1, "web", 1, "exit-code");
    reset(&e).await;
    let (_, payload) = e.vm_programs.events().pop().unwrap();
    assert_eq!(payload["restored"], json!(["api"]));
    let reason = "exited: status 1, result exit-code";
    let failed = json!([{ "name": "web", "reason": reason }]);
    assert_eq!(payload["failed"], failed);
    let counts = restart_counts(&e).await;
    assert_eq!(counts, [("api".to_string(), 1), ("web".to_string(), 1)]);
}

/// A replayed program that exited at once gets no keep-awake time back.
#[tokio::test(start_paused = true)]
async fn a_replayed_program_that_exits_at_once_gets_no_keep_awake_time() {
    let (e, rows) = keep_awake_env();
    for name in ["web", "api"] {
        let args = json!({ "name": name, "command": WEB, "keep_awake_minutes": 30 });
        start(&e, args).await;
    }
    exit_after(&e, 1, "web", 1, "exit-code");
    reset(&e).await;
    let vm = e.f.store.rows().remove(0);
    let kept = rows.keep_awake_rows(&vm).await.unwrap();
    let names: Vec<&str> = kept.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["api"]);
}

/// A program that exits only after the settle window is restored: the replay did not wait for it.
#[tokio::test(start_paused = true)]
async fn a_replayed_program_still_running_after_the_window_stays_restored() {
    let e = env();
    start(&e, web()).await;
    exit_after(&e, 60, "web", 1, "exit-code");
    reset(&e).await;
    let (_, payload) = e.vm_programs.events().pop().unwrap();
    assert_eq!(payload["restored"], json!(["web"]));
    assert_eq!(payload["failed"], json!([]));
}

/// A replayed program that exits 0 with result success within the window finished its job: its
/// record is forgotten (and logged as a clean exit) and it is neither restored nor failed; one that
/// fails in the same window keeps being reported failed.
#[tokio::test(start_paused = true)]
async fn a_replayed_program_that_exits_cleanly_at_once_is_forgotten_not_failed() {
    let e = env();
    start(&e, web()).await;
    start(&e, json!({ "name": "api", "command": "serve" })).await;
    start(&e, json!({ "name": "job", "command": "run" })).await;
    exit_after(&e, 1, "web", 0, "success");
    exit_after(&e, 1, "job", 1, "exit-code");
    let logs = LogLines::default();
    let _guard = logs.capture();
    reset(&e).await;
    let (_, payload) = e.vm_programs.events().pop().unwrap();
    assert_eq!(payload["restored"], json!(["api"]));
    let reason = "exited: status 1, result exit-code";
    assert_eq!(
        payload["failed"],
        json!([{ "name": "job", "reason": reason }])
    );
    let names: Vec<String> = restart_counts(&e).await.into_iter().map(|r| r.0).collect();
    assert_eq!(names, ["api", "job"]);
    let want = ["table=vm_program", "name=web", "reason=clean_exit"];
    assert_eq!(logs.deletes(&want).len(), 1, "no delete line with {want:?}");
}

/// A replayed program that exits cleanly at once gets no keep-awake time back.
#[tokio::test(start_paused = true)]
async fn a_replayed_program_that_exits_cleanly_at_once_gets_no_keep_awake_time() {
    let (e, rows) = keep_awake_env();
    let args = json!({ "name": "web", "command": WEB, "keep_awake_minutes": 30 });
    start(&e, args).await;
    exit_after(&e, 1, "web", 0, "success");
    reset(&e).await;
    let vm = e.f.store.rows().remove(0);
    assert_eq!(rows.keep_awake_rows(&vm).await.unwrap(), []);
}
