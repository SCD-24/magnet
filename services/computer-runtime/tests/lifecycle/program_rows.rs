//! How long an owner row lives: the daemon is asked before a row can hold a VM awake, a start in
//! flight keeps its row through any stop, and a cold boot on any path removes the VM's rows.

use std::time::Duration;

use computer_runtime::clock::Clock;
use computer_runtime::config::{IdleTimers, DEFAULT_VM_CLAIM_TIMEOUT_SECS};
use computer_runtime::desktop::START_PROGRAM_DEADLINE_S;
use computer_runtime::driver::ColdBootReason;
use computer_runtime::machine::{DeleteReason, Transition, VmState};
use computer_runtime::programs::{ProgramStore, PROGRAM_START_TRACK_S};
use serde_json::json;
use tonic::{Code, Status};

use crate::common::actions::{env, run_tool, start_web, timed_env, Env};
use crate::common::{shared, Fixture, AGENT, USER};

/// Timers whose pause comes before a recorded start's mark expires.
const TIMERS: IdleTimers = IdleTimers {
    pause_after: 60,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

const ASKED: &str = "has_running_programs";
/// Makes the fake daemon answer a start with an error of its own.
const ANSWERS_FAILED: &str = "agent_input_answer";

fn count<F>(e: &Env<F>, op: &str) -> usize {
    e.desktops.calls().iter().filter(|c| c.op == op).count()
}

fn state(e: &Env<Fixture>) -> VmState {
    e.f.store.rows()[0].state
}

#[allow(clippy::result_large_err)]
async fn start<F>(e: &Env<F>, name: &str) -> Result<(), Status> {
    let args = json!({ "name": name, "command": "python3 -m http.server" });
    let started = run_tool(e, "computer@1:start_program", args).await;
    started.map(|_| ())
}

async fn stop(e: &Env<Fixture>, name: &str) {
    let args = json!({ "name": name });
    run_tool(e, "computer@1:stop_program", args).await.unwrap();
}

/// The owner has an unfinished task unrelated to any program, and the VM's idle timer ran out.
fn unrelated_task_on_an_idle_vm(e: &Env<Fixture>) {
    e.programs.set_unfinished(AGENT, true);
    e.f.clock.advance(TIMERS.pause_after);
}

async fn tick(e: &Env<Fixture>) -> usize {
    e.lifecycle.idle_tick(&TIMERS).await
}

#[tokio::test]
async fn a_program_stopped_earlier_then_an_unrelated_task_lets_the_vm_sleep() {
    let e = env();
    start_web(&e).await;
    stop(&e, "web").await;
    assert_eq!(e.programs.rows(), vec![], "a successful stop drops the row");
    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state(&e), VmState::Paused);
}

#[tokio::test]
async fn a_stop_whose_row_stayed_still_lets_the_vm_sleep_at_a_later_scan() {
    let e = env();
    start_web(&e).await;
    e.desktops.fail_on(ASKED);
    stop(&e, "web").await;
    assert_eq!(e.programs.rows().len(), 1, "the daemon could not tell");
    e.desktops.succeed_on(ASKED);
    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state(&e), VmState::Paused);
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_crashed_program_then_an_unrelated_task_lets_the_vm_sleep() {
    let e = env();
    start_web(&e).await;
    e.desktops.exit_programs(AGENT);
    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state(&e), VmState::Paused);
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_running_program_with_an_unfinished_task_holds_the_vm() {
    let e = env();
    start_web(&e).await;
    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state(&e), VmState::Running);
    assert_eq!(e.programs.rows().len(), 1);
    assert_eq!(count(&e, ASKED), 1);
}

#[tokio::test]
async fn a_row_that_holds_nothing_costs_no_call_to_the_daemon() {
    let e = env();
    start_web(&e).await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1, "no unfinished task");
    assert_eq!(count(&e, ASKED), 0);
    assert_eq!(
        e.programs.rows().len(),
        1,
        "the row stays for the next wake"
    );
}

#[tokio::test]
async fn a_failed_call_keeps_the_row_and_holds_the_vm_no_longer_than_the_task() {
    let e = env();
    start_web(&e).await;
    e.desktops.exit_programs(AGENT);
    e.desktops.fail_on(ASKED);
    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state(&e), VmState::Running);
    assert_eq!(e.programs.rows().len(), 1);

    e.programs.set_unfinished(AGENT, false);
    assert_eq!(tick(&e).await, 1, "the call still fails; the task is done");
    assert_eq!(state(&e), VmState::Paused);
    assert_eq!(e.programs.rows().len(), 1);
}

#[tokio::test]
async fn stopping_one_of_two_programs_keeps_the_row_for_the_other() {
    let e = env();
    start(&e, "web").await.unwrap();
    start(&e, "api").await.unwrap();
    stop(&e, "web").await;
    assert_eq!(e.programs.rows().len(), 1);
    stop(&e, "api").await;
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_start_the_daemon_refused_drops_the_row_unless_another_program_runs() {
    let e = env();
    e.desktops.hold_for_user(true);
    assert!(start(&e, "web").await.is_err());
    assert_eq!(e.programs.rows(), vec![]);

    e.desktops.hold_for_user(false);
    start(&e, "web").await.unwrap();
    e.desktops.hold_for_user(true);
    assert!(start(&e, "api").await.is_err());
    let rows = e.programs.rows();
    assert_eq!((rows.len(), rows[0].starts_open), (1, 0));
    assert_eq!(e.desktops.running_programs(AGENT), ["web"]);
}

/// A daemon that answered with an error, as when systemd-run fails, will not start the program
/// later, so no mark is left to wait out.
#[tokio::test]
async fn a_start_the_daemon_answered_with_an_error_drops_the_row_unless_another_program_runs() {
    let e = env();
    e.desktops.fail_on(ANSWERS_FAILED);
    let failed = start(&e, "web").await.unwrap_err();
    assert_eq!(
        (failed.code(), failed.message()),
        (Code::Unavailable, "driver_failed")
    );
    assert_eq!(e.programs.rows(), vec![]);
    assert_eq!(count(&e, ASKED), 1, "the daemon's listing decided");

    e.desktops.succeed_on(ANSWERS_FAILED);
    start(&e, "web").await.unwrap();
    e.desktops.fail_on(ANSWERS_FAILED);
    assert!(start(&e, "api").await.is_err());
    let rows = e.programs.rows();
    assert_eq!((rows.len(), rows[0].starts_open), (1, 0));
    assert_eq!(e.desktops.running_programs(AGENT), ["web"]);
}

/// A daemon that did not answer may have started the program, so the row outlives the failure:
/// it counts as in flight, then the daemon's answer decides.
#[tokio::test]
async fn a_start_with_no_answer_stays_in_flight_until_the_daemon_can_tell() {
    let e = env();
    e.desktops.fail_on("agent_input");
    assert!(start(&e, "web").await.is_err());
    e.desktops.succeed_on("agent_input");
    let vm = e.f.store.rows().remove(0);
    e.desktops.run_program(&vm.id, AGENT, "web");

    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(count(&e, ASKED), 0, "in flight: no answer can vouch for it");

    e.f.clock.advance(PROGRAM_START_TRACK_S);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(count(&e, ASKED), 1);
    e.desktops.exit_programs(AGENT);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(e.programs.rows(), vec![]);
}

/// The race of a start and a due stop: the agent is archived after the start was recorded and
/// before it reaches the daemon. The scan between them must not forget the row, and the program
/// that then appears is stopped by the next scan.
#[tokio::test(start_paused = true)]
async fn a_start_racing_a_due_stop_leaves_no_untracked_program() {
    let e = env();
    e.desktops.set_input_delay(Duration::from_secs(10));
    let scan_mid_start = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(e.desktops.running_programs(AGENT), Vec::<String>::new());
        e.programs.set_should_stop(AGENT, true);
        tick(&e).await;
        assert_eq!(
            count(&e, "stop_programs"),
            0,
            "it could not see the program"
        );
        assert_eq!(e.programs.rows().len(), 1);
    };
    let (started, ()) = tokio::join!(start(&e, "web"), scan_mid_start);
    started.unwrap();
    assert_eq!(e.desktops.running_programs(AGENT), ["web"]);
    assert_eq!(e.programs.rows().len(), 1);

    tick(&e).await;
    assert_eq!(e.desktops.running_programs(AGENT), Vec::<String>::new());
    assert_eq!(e.programs.rows(), vec![]);
}

/// A start that first waits out a pending stop, as of programs that ignore SIGTERM, is on the wire
/// past 150 s from when it began. A mark timed from before the stop would expire under it: the scan
/// would forget the row, and the input would then land a program with no row.
#[tokio::test(start_paused = true)]
async fn the_mark_of_a_start_is_timed_from_after_the_pending_stop_it_waited_for() {
    const STOP_S: u64 = 30;
    const DIAL_S: u64 = 5;
    let scan_timers = IdleTimers {
        pause_after: 600,
        ..TIMERS
    };
    let e = timed_env(DEFAULT_VM_CLAIM_TIMEOUT_SECS);
    start_web(&e).await;
    let row = e.programs.rows().remove(0);
    e.programs.mark_stop(&row).await.unwrap();
    e.desktops
        .set_stop_programs_delay(Duration::from_secs(STOP_S));
    let on_the_wire = Duration::from_secs(START_PROGRAM_DEADLINE_S + DIAL_S);
    e.desktops.set_input_delay(on_the_wire);
    let stop_ends = e.f.clock.now_secs() + i64::try_from(STOP_S).unwrap();

    let scan_past_a_mark_from_before_the_stop = async {
        let track = PROGRAM_START_TRACK_S.unsigned_abs();
        tokio::time::sleep(Duration::from_secs(track + 1)).await;
        let rows = e.programs.rows();
        assert_eq!(rows[0].start_until, stop_ends + PROGRAM_START_TRACK_S);
        e.programs.set_should_stop(AGENT, true);
        e.lifecycle.idle_tick(&scan_timers).await;
        assert_eq!(count(&e, "stop_programs"), 1, "only the pending stop ran");
        assert_eq!(e.programs.rows().len(), 1);
    };
    let (started, ()) = tokio::join!(start(&e, "api"), scan_past_a_mark_from_before_the_stop);
    started.unwrap();
    assert_eq!(e.desktops.running_programs(AGENT), ["api"]);
    assert_eq!(
        e.programs.rows().len(),
        1,
        "the program that landed has a row"
    );
}

/// A runtime that crashed between the record and the start's end leaves the row in flight. The
/// mark expires, and the next scan then stops whatever landed and forgets the row.
#[tokio::test]
async fn a_crash_between_the_record_and_the_end_of_a_start_clears_by_itself() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let now = e.f.clock.now_secs();
    let until = now + PROGRAM_START_TRACK_S;
    let store = &e.programs;
    store.record_owner(&vm, AGENT, now, until).await.unwrap();
    e.desktops.run_program(&vm.id, AGENT, "web");
    e.programs.set_should_stop(AGENT, true);

    tick(&e).await;
    assert_eq!(count(&e, "stop_programs"), 0);
    assert_eq!(e.programs.rows().len(), 1);

    e.f.clock.advance(PROGRAM_START_TRACK_S);
    tick(&e).await;
    assert_eq!(e.desktops.running_programs(AGENT), Vec::<String>::new());
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_crashed_start_that_never_landed_holds_the_vm_only_until_its_mark_expires() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let now = e.f.clock.now_secs();
    let until = now + PROGRAM_START_TRACK_S;
    let store = &e.programs;
    store.record_owner(&vm, AGENT, now, until).await.unwrap();
    unrelated_task_on_an_idle_vm(&e);
    assert_eq!(tick(&e).await, 0);

    e.f.clock.advance(PROGRAM_START_TRACK_S);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(e.programs.rows(), vec![]);
}

async fn hibernate(e: &Env<Fixture>) {
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
}

async fn delete_agent(e: &Env<Fixture>) {
    e.lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::AgentDeleted)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_restore_that_cold_boots_forgets_the_rows_and_their_pending_stops() {
    let e = env();
    start_web(&e).await;
    hibernate(&e).await;
    delete_agent(&e).await;
    let vm = e.f.store.rows().remove(0);
    e.f.driver.set_renewal_due(&vm.id);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(e.f.driver.count("restore"), 1);
    assert_eq!(e.programs.rows(), vec![]);
    assert_eq!(count(&e, "stop_programs"), 0, "nothing is left to stop");
}

/// A restore that cold-boots because its snapshot was unusable (not for a renewal) ends the VM
/// RUNNING, forgets the program rows and their pending stops like any cold boot, from the local
/// snapshot and from cold storage alike.
#[tokio::test]
async fn a_restore_that_fell_back_to_a_cold_boot_forgets_the_rows() {
    for archived in [false, true] {
        let e = env();
        start_web(&e).await;
        hibernate(&e).await;
        delete_agent(&e).await;
        let mut row = e.lifecycle.status(&shared(USER)).await.unwrap();
        if archived {
            e.lifecycle
                .advance(&row, Transition::Archive)
                .await
                .unwrap();
            row = e.lifecycle.status(&shared(USER)).await.unwrap();
        }
        e.f.driver
            .set_snapshot_unusable(&row.id, ColdBootReason::SnapshotRejected);
        let up = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(up.state, VmState::Running, "archived={archived}");
        let op = if archived {
            "restore_archived"
        } else {
            "restore"
        };
        assert_eq!(e.f.driver.count(op), 1, "archived={archived}");
        assert_eq!(e.programs.rows(), vec![], "archived={archived}");
        assert_eq!(count(&e, "stop_programs"), 0, "nothing is left to stop");
    }
}

#[tokio::test]
async fn a_restore_from_cold_storage_that_cold_boots_forgets_the_rows() {
    let e = env();
    start_web(&e).await;
    hibernate(&e).await;
    let row = e.lifecycle.status(&shared(USER)).await.unwrap();
    e.lifecycle
        .advance(&row, Transition::Archive)
        .await
        .unwrap();
    e.f.driver.set_renewal_due(&row.id);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(e.f.driver.count("restore_archived"), 1);
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_restore_of_the_guest_keeps_its_rows_and_runs_its_pending_stops() {
    let e = env();
    start_web(&e).await;
    hibernate(&e).await;
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(e.programs.rows().len(), 1);

    hibernate(&e).await;
    delete_agent(&e).await;
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(count(&e, "stop_programs"), 1);
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_cold_boot_keeps_the_row_of_a_start_that_may_still_land() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let now = e.f.clock.now_secs();
    let until = now + PROGRAM_START_TRACK_S;
    let store = &e.programs;
    store.record_owner(&vm, AGENT, now, until).await.unwrap();
    e.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(e.programs.rows().len(), 1);
}
