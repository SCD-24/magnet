//! What keeps a VM awake for its background programs, the stops of programs the runtime starts
//! itself, on a RUNNING VM and on a sleeping one at its next wake, and what a cold boot leaves.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use computer_runtime::config::IdleTimers;
use computer_runtime::desktop::FAKE_PROGRAM_LIST_RESULT;
use computer_runtime::execute::Outcome;
use computer_runtime::machine::{DeleteReason, VmState};
use computer_runtime::programs::ProgramStore;
use computer_runtime::settings::Change;
use computer_runtime::vm_programs::VmProgramStore;
use serde_json::json;
use tonic::Code;

use crate::common::actions::{env, run_tool, start_web, Env};
use crate::common::{isolated, shared, Fixture, AGENT, USER};

/// One way of making `AGENT`'s programs due to stop.
type Stop<'a> = Pin<Box<dyn Future<Output = ()> + 'a>>;

const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

fn stops(e: &Env<Fixture>) -> Vec<String> {
    let calls = e.desktops.calls().into_iter();
    let stops = calls.filter(|c| c.op == "stop_programs");
    stops.map(|c| c.agent_id).collect()
}

/// The names of the recorded programs (`computer.vm_program`) of the first VM.
async fn recorded(e: &Env<Fixture>) -> Vec<String> {
    let vm = e.f.store.rows().remove(0);
    let rows = e.vm_programs.list_programs(&vm).await.unwrap();
    rows.into_iter().map(|r| r.name).collect()
}

async fn tick(e: &Env<Fixture>) {
    e.lifecycle.idle_tick(&TIMERS).await;
}

async fn move_to_own_vm(e: &Env<Fixture>) {
    let change = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: e.lifecycle.settings(USER, AGENT).await.unwrap().version,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();
}

async fn delete_agent(e: &Env<Fixture>) {
    e.lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::AgentDeleted)
        .await
        .unwrap();
}

fn archive(e: &Env<Fixture>) {
    e.programs.set_should_stop(AGENT, true);
}

/// `AGENT`'s program, stopped by `reason`, on a RUNNING VM: at the next scan, and only once.
async fn assert_stops_when_running(reason: fn(&Env<Fixture>) -> Stop<'_>) {
    let e = env();
    start_web(&e).await;
    assert_eq!(stops(&e), Vec::<String>::new());
    reason(&e).await;
    tick(&e).await;
    assert_eq!(stops(&e), [AGENT]);
    assert_eq!(e.programs.rows(), vec![]);
    assert_eq!(
        recorded(&e).await,
        Vec::<String>::new(),
        "no cold boot starts it again"
    );
    tick(&e).await;
    assert_eq!(stops(&e), [AGENT], "a confirmed stop is not repeated");
}

/// `AGENT`'s program, stopped by `reason`, on a PAUSED VM: nothing until it wakes.
async fn assert_stops_at_next_wake(reason: fn(&Env<Fixture>) -> Stop<'_>) {
    let e = env();
    start_web(&e).await;
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    reason(&e).await;
    tick(&e).await;
    assert_eq!(
        stops(&e),
        Vec::<String>::new(),
        "a sleeping VM is not woken"
    );
    assert_eq!(e.f.store.rows()[0].state, VmState::Paused);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(stops(&e), [AGENT]);
    assert_eq!(e.programs.rows(), vec![]);
    assert_eq!(
        recorded(&e).await,
        Vec::<String>::new(),
        "no cold boot starts it again"
    );
}

fn by_delete(e: &Env<Fixture>) -> Stop<'_> {
    Box::pin(delete_agent(e))
}

fn by_archive(e: &Env<Fixture>) -> Stop<'_> {
    archive(e);
    Box::pin(async {})
}

fn by_move(e: &Env<Fixture>) -> Stop<'_> {
    Box::pin(move_to_own_vm(e))
}

#[tokio::test]
async fn delete_stops_programs_on_a_running_vm() {
    assert_stops_when_running(by_delete).await;
}

#[tokio::test]
async fn delete_stops_programs_on_a_sleeping_vm_at_next_wake() {
    assert_stops_at_next_wake(by_delete).await;
}

#[tokio::test]
async fn archive_stops_programs_on_a_running_vm() {
    assert_stops_when_running(by_archive).await;
}

#[tokio::test]
async fn archive_stops_programs_on_a_sleeping_vm_at_next_wake() {
    assert_stops_at_next_wake(by_archive).await;
}

#[tokio::test]
async fn a_placement_change_stops_programs_on_a_running_vm() {
    assert_stops_when_running(by_move).await;
}

#[tokio::test]
async fn a_placement_change_stops_programs_on_a_sleeping_vm_at_next_wake() {
    assert_stops_at_next_wake(by_move).await;
}

#[tokio::test]
async fn a_placement_change_leaves_the_programs_on_the_vm_it_moved_to() {
    let e = env();
    move_to_own_vm(&e).await;
    start_web(&e).await;
    tick(&e).await;
    assert_eq!(stops(&e), Vec::<String>::new());
    assert_eq!(e.programs.rows().len(), 1);
    let vm = e.f.store.rows().remove(0);
    assert_eq!(vm.kind, isolated(USER, AGENT).kind);
}

#[tokio::test]
async fn a_placement_change_whose_mark_is_lost_still_stops_at_the_next_scan() {
    let e = env();
    start_web(&e).await;
    e.programs.fail_writes(true);
    move_to_own_vm(&e).await;
    assert!(!e.programs.rows()[0].stop_pending);
    tick(&e).await;
    assert_eq!(stops(&e), [AGENT]);
}

#[tokio::test]
async fn a_delete_whose_mark_cannot_be_written_fails_so_the_platform_retries() {
    let e = env();
    start_web(&e).await;
    e.programs.fail_writes(true);
    let err = e
        .lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::AgentDeleted)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Internal);
    e.programs.fail_writes(false);
    delete_agent(&e).await;
    assert!(e.programs.rows()[0].stop_pending);
}

#[tokio::test]
async fn a_stop_that_fails_stays_pending_and_is_retried_at_each_scan() {
    let e = env();
    start_web(&e).await;
    delete_agent(&e).await;
    e.desktops.fail_on("stop_programs");
    tick(&e).await;
    tick(&e).await;
    assert_eq!(stops(&e).len(), 2);
    assert!(e.programs.rows()[0].stop_pending);
    e.desktops.succeed_on("stop_programs");
    tick(&e).await;
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_stop_that_fails_at_the_wake_does_not_fail_the_wake_and_the_scan_retries_it() {
    let e = env();
    start_web(&e).await;
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    delete_agent(&e).await;
    e.desktops.fail_on("stop_programs");
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(vm.state, VmState::Running);
    assert!(e.programs.rows()[0].stop_pending);
    e.desktops.succeed_on("stop_programs");
    tick(&e).await;
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_read_that_fails_stops_nothing_and_the_next_scan_decides() {
    let e = env();
    start_web(&e).await;
    archive(&e);
    e.programs.fail_facts(true);
    tick(&e).await;
    assert_eq!(stops(&e), Vec::<String>::new());
    e.programs.fail_facts(false);
    tick(&e).await;
    assert_eq!(stops(&e), [AGENT]);
}

#[tokio::test]
async fn an_archived_agents_running_task_cannot_start_a_program() {
    let e = env();
    archive(&e);
    let args = json!({ "name": "web", "command": "python3 -m http.server" });
    let refused = run_tool(&e, "computer@1:start_program", args).await;
    assert_eq!(refused.unwrap_err().message(), "programs_stop_due");
    assert_eq!(e.desktops.inputs().len(), 0, "the start was not sent");
    assert_eq!(e.programs.rows(), vec![]);
}

#[tokio::test]
async fn a_start_runs_a_pending_stop_first_or_stays_free_to_retry() {
    let e = env();
    start_web(&e).await;
    let inputs = e.desktops.inputs().len();
    move_to_own_vm(&e).await;
    assert!(e.programs.rows()[0].stop_pending);
    // Back on the shared VM before the scan: the old program must still go, the new one stay.
    let back = Change {
        isolated: false,
        shared_enabled: false,
        expected_version: e.lifecycle.settings(USER, AGENT).await.unwrap().version,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &back)
        .await
        .unwrap();
    e.desktops.fail_on("stop_programs");
    let args = json!({ "name": "web", "command": "python3 -m http.server" });
    let refused = run_tool(&e, "computer@1:start_program", args.clone());
    let refused = refused.await.unwrap_err();
    assert_eq!(refused.message(), "programs_stop_pending");
    assert_eq!(e.desktops.inputs().len(), inputs, "the start was not sent");

    e.desktops.succeed_on("stop_programs");
    run_tool(&e, "computer@1:start_program", args)
        .await
        .unwrap();
    assert_eq!(stops(&e).last().map(String::as_str), Some(AGENT));
    let rows = e.programs.rows();
    assert_eq!((rows.len(), rows[0].stop_pending), (1, false));
    tick(&e).await;
    assert_eq!(e.programs.rows().len(), 1, "the new program stays");
}

#[tokio::test]
async fn a_stop_cannot_forget_a_start_that_raced_it() {
    let e = env();
    start_web(&e).await;
    let read = e.programs.rows().remove(0);
    let vm = e.f.store.rows().remove(0);
    e.programs.record_owner(&vm, AGENT, 0, 0).await.unwrap();
    e.programs.forget_owner(&read).await.unwrap();
    assert_eq!(e.programs.rows().len(), 1);
}

#[tokio::test]
async fn a_stop_of_a_forgotten_row_spares_the_row_inserted_after_it() {
    let e = env();
    start_web(&e).await;
    let swept = e.programs.rows().remove(0);
    let vm = e.f.store.rows().remove(0);
    e.programs.forget_owner(&swept).await.unwrap();
    e.programs.record_owner(&vm, AGENT, 0, 0).await.unwrap();
    e.programs.forget_owner(&swept).await.unwrap();
    assert_eq!(e.programs.rows().len(), 1, "the new start keeps its row");
}

#[tokio::test]
async fn a_cold_boot_forgets_the_programs_and_lists_none_without_an_error() {
    let e = env();
    start_web(&e).await;
    delete_agent(&e).await;
    // As `agent_programs_should_stop` answers for a deleted agent: its recorded program is not
    // started again after the cold boot.
    archive(&e);
    e.programs.set_unfinished(AGENT, true);
    let vm = e.lifecycle.reset(&shared(USER)).await.unwrap();
    e.lifecycle.programs_replayed(&vm.id).await;
    assert_eq!(e.programs.rows(), vec![]);
    assert_eq!(
        stops(&e),
        Vec::<String>::new(),
        "nothing to stop: they are gone"
    );

    let list = run_tool(&e, "computer@1:list_programs", json!({}))
        .await
        .unwrap();
    let Outcome::Executed(output) = list else {
        panic!("replayed")
    };
    assert_eq!(output.result, FAKE_PROGRAM_LIST_RESULT);

    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(
        e.lifecycle.idle_tick(&TIMERS).await,
        1,
        "no program keeps it awake"
    );
    assert_eq!(e.f.store.rows()[0].state, VmState::Paused);
}

#[tokio::test]
async fn the_sweep_reaches_every_vm_past_one_page() {
    const VMS: usize = 101;
    let e = env();
    for _ in 0..VMS {
        let user = ulid::Ulid::generate().to_string();
        let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
        e.programs.record_owner(&vm, AGENT, 0, 0).await.unwrap();
    }
    archive(&e);
    tick(&e).await;
    assert_eq!(stops(&e).len(), VMS);
}

/// A RUNNING shared VM on which `AGENT` started a program, with its idle timer run out.
async fn idle_vm_with_a_program() -> Env<Fixture> {
    let e = env();
    start_web(&e).await;
    e.f.clock.advance(TIMERS.pause_after);
    e
}

fn state_of(e: &Env<Fixture>) -> VmState {
    e.f.store.rows()[0].state
}

const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

#[tokio::test]
async fn a_program_keeps_its_vm_awake_only_while_its_owner_has_an_unfinished_task() {
    let e = idle_vm_with_a_program().await;
    e.programs.set_unfinished(AGENT, true);
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    assert_eq!(e.f.driver.count("pause"), 0);

    e.programs.set_unfinished(AGENT, false);
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn a_running_program_whose_owner_has_no_task_freezes_with_the_vm() {
    let e = idle_vm_with_a_program().await;
    e.programs.set_unfinished(OTHER_AGENT, true);
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn an_unfinished_task_alone_keeps_nothing_awake() {
    let e = env();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.programs.set_unfinished(AGENT, true);
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn an_archived_owner_with_an_unfinished_task_keeps_nothing_awake() {
    let e = idle_vm_with_a_program().await;
    e.programs.set_unfinished(AGENT, true);
    e.programs.set_should_stop(AGENT, true);
    e.desktops.fail_on("stop_programs");
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn a_read_that_fails_neither_freezes_the_vm_nor_stops_its_programs() {
    let e = idle_vm_with_a_program().await;
    e.programs.fail_facts(true);
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
    let stops = e
        .desktops
        .calls()
        .into_iter()
        .filter(|c| c.op == "stop_programs");
    assert_eq!(stops.count(), 0);
    e.programs.fail_facts(false);
    assert_eq!(e.lifecycle.idle_tick(&TIMERS).await, 1);
}

/// Collects the lines a test subscriber writes.
#[derive(Clone, Default)]
pub(crate) struct LogLines(Arc<Mutex<Vec<u8>>>);

impl io::Write for LogLines {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl LogLines {
    /// Installs a subscriber for the current thread that ends with the returned guard.
    pub(crate) fn capture(&self) -> tracing::subscriber::DefaultGuard {
        let sub = tracing_subscriber::fmt()
            .with_writer({
                let lines = self.clone();
                move || lines.clone()
            })
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO)
            .finish();
        tracing::subscriber::set_default(sub)
    }

    /// The captured lines, quotes dropped, that carry the program-record delete message and every
    /// `field`.
    pub(crate) fn deletes(&self, fields: &[&str]) -> Vec<String> {
        let text = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
        let text = text.replace('"', "");
        let has_all = |l: &&str| fields.iter().all(|f| l.contains(f));
        let deleted = text
            .lines()
            .filter(|l| l.contains("program record deleted"));
        deleted.filter(has_all).map(str::to_owned).collect()
    }
}

#[tokio::test]
async fn a_clean_exit_forgotten_by_the_sweep_logs_the_delete() {
    let e = env();
    start_web(&e).await;
    let vm_id = e.f.store.rows()[0].id.clone();
    e.desktops.end_program(&vm_id, AGENT, "web", 0, "success");
    let logs = LogLines::default();
    let _guard = logs.capture();
    tick(&e).await;
    let want = [
        "table=vm_program",
        &format!("vm_id={vm_id}"),
        &format!("agent_id={AGENT}"),
        "name=web",
        "reason=clean_exit",
    ];
    assert_eq!(logs.deletes(&want).len(), 1, "no delete line with {want:?}");
}

#[tokio::test]
async fn stop_owner_logs_the_delete_of_each_program_record_and_the_owner_row() {
    let e = env();
    start_web(&e).await;
    let vm_id = e.f.store.rows()[0].id.clone();
    delete_agent(&e).await;
    let logs = LogLines::default();
    let _guard = logs.capture();
    tick(&e).await;
    let (vm, agent) = (format!("vm_id={vm_id}"), format!("agent_id={AGENT}"));
    let program = [
        "table=vm_program",
        &vm,
        &agent,
        "name=web",
        "reason=owner_stopped",
    ];
    let owner = [
        "table=vm_program_owner",
        &vm,
        &agent,
        "reason=owner_stopped",
    ];
    assert_eq!(
        logs.deletes(&program).len(),
        1,
        "no delete line with {program:?}"
    );
    assert_eq!(
        logs.deletes(&owner).len(),
        1,
        "no delete line with {owner:?}"
    );
}
