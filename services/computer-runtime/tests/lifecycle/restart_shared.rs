//! `RestartToApply` onto a fresh system disk, and `RestartSharedComputer`: the same restart of the
//! user's shared VM, named by the user alone.

#![allow(clippy::result_large_err)]

use std::time::Duration;

use computer_runtime::control::Action;
use computer_runtime::machine::VmState;
use computer_runtime::programs::ProgramStore;
use computer_runtime::settings::Change;
use computer_runtime::store::{VmKey, VmRow, VmStore};
use tonic::Code;

use crate::common::actions::{env, Env};
use crate::common::{isolated, shared, Fixture, AGENT, T0, USER};

const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
/// How long each fake driver call of a slow boot takes.
const BOOT: Duration = Duration::from_secs(60);
/// Driver calls a slow boot waits out, with room to spare, before it settles.
const BOOT_CALLS: u32 = 4;

/// The isolated VM of `AGENT`, running.
async fn isolated_vm(e: &Env<Fixture>) -> VmRow {
    let change = Change {
        isolated: true,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();
    e.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap()
}

/// `RestartToApply` of `AGENT` as the RPC runs it, waiting for the boot to settle.
async fn restart_agent(e: &Env<Fixture>, fresh: bool) -> VmRow {
    let starting = e
        .lifecycle
        .restart_agent_detached(USER.into(), AGENT.into(), false, fresh)
        .await
        .unwrap();
    tokio::time::sleep(BOOT).await;
    starting
}

async fn restart_shared(e: &Env<Fixture>, confirm: bool) -> Result<VmRow, tonic::Status> {
    e.lifecycle
        .restart_shared_detached(USER.into(), confirm, false)
        .await
}

fn assert_refused(result: Result<VmRow, tonic::Status>, message: &str) {
    let refused = result.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::FailedPrecondition, message)
    );
}

/// Records a program of `agent` on `vm`, ended as a start the daemon answered.
async fn program(e: &Env<Fixture>, vm: &VmRow, agent: &str) {
    e.programs.record_owner(vm, agent, T0, T0).await.unwrap();
    e.programs.end_start(vm, agent).await.unwrap();
    e.desktops.run_program(&vm.id, agent, "web");
}

async fn row(e: &Env<Fixture>, key: &VmKey) -> VmRow {
    e.lifecycle.status(key).await.unwrap()
}

#[tokio::test(start_paused = true)]
async fn a_fresh_restart_asks_for_a_fresh_disk_before_booting_and_clears_it_once_running() {
    let e = env();
    isolated_vm(&e).await;
    let starting = restart_agent(&e, true).await;
    assert!(starting.fresh_root_next, "asked under the claim");
    let vm = row(&e, &isolated(USER, AGENT)).await;
    assert_eq!(vm.state, VmState::Running);
    assert_eq!(e.f.driver.fresh_roots(), [false, true]);
    assert!(!vm.fresh_root_next);
}

#[tokio::test(start_paused = true)]
async fn a_restart_not_asked_to_be_fresh_keeps_the_disk() {
    let e = env();
    isolated_vm(&e).await;
    let starting = restart_agent(&e, false).await;
    assert!(!starting.fresh_root_next);
    assert_eq!(e.f.driver.count("reset"), 1);
    assert_eq!(e.f.driver.fresh_roots(), [false, false]);
}

#[tokio::test(start_paused = true)]
async fn a_failed_fresh_restart_keeps_the_ask_for_the_next_boot() {
    let e = env();
    isolated_vm(&e).await;
    e.f.driver.fail_on("reset");
    restart_agent(&e, true).await;
    let vm = row(&e, &isolated(USER, AGENT)).await;
    assert_eq!(vm.state, VmState::Failed);
    assert!(vm.fresh_root_next);
}

#[tokio::test(start_paused = true)]
async fn the_shared_vm_restarts_with_no_agent_on_it() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let starting = restart_shared(&e, false).await.unwrap();
    assert_eq!((&starting.id, starting.state), (&vm.id, VmState::Starting));
    tokio::time::sleep(BOOT).await;
    assert_eq!(row(&e, &shared(USER)).await.state, VmState::Running);
    assert_eq!(e.f.driver.count("reset"), 1);
    assert_eq!(e.f.driver.fresh_roots(), [false, false]);
}

#[tokio::test(start_paused = true)]
async fn a_fresh_shared_restart_boots_fresh() {
    let e = env();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let detached = e
        .lifecycle
        .restart_shared_detached(USER.into(), false, true);
    assert!(detached.await.unwrap().fresh_root_next);
    tokio::time::sleep(BOOT).await;
    assert_eq!(e.f.driver.fresh_roots(), [false, true]);
    assert!(!row(&e, &shared(USER)).await.fresh_root_next);
}

#[tokio::test]
async fn the_lock_of_any_agent_on_the_shared_vm_refuses() {
    let e = env();
    e.f.store.add_agent(USER, OTHER_AGENT);
    e.locks.add_agent(USER, OTHER_AGENT);
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.f.store.open_desktop(&vm, OTHER_AGENT).await.unwrap();
    e.lifecycle
        .control
        .apply(USER, OTHER_AGENT, Action::TakeOver, None)
        .await
        .unwrap();
    assert_refused(restart_shared(&e, true).await, "restart_input_held");
    assert_eq!(e.f.driver.count("reset"), 0);
}

#[tokio::test]
async fn an_unfinished_task_of_any_agent_on_the_shared_vm_refuses() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.programs
        .record_owner(&vm, OTHER_AGENT, T0, T0)
        .await
        .unwrap();
    e.programs.set_unfinished(OTHER_AGENT, true);
    assert_refused(restart_shared(&e, true).await, "restart_tasks_unfinished");
    assert_eq!(e.f.driver.count("reset"), 0);
}

#[tokio::test]
async fn running_programs_refuse_the_shared_restart_until_confirmed() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    program(&e, &vm, AGENT).await;
    assert_refused(restart_shared(&e, false).await, "restart_programs_running");
    assert_eq!(e.f.driver.count("reset"), 0);
    assert_eq!(restart_shared(&e, true).await.unwrap().id, vm.id);
}

#[tokio::test]
async fn no_shared_vm_answers_not_found_and_leaves_an_isolated_vm_alone() {
    let e = env();
    isolated_vm(&e).await;
    let before = e.f.driver.calls();
    let refused = restart_shared(&e, true).await.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::NotFound, "vm_not_found")
    );
    assert_eq!(e.f.driver.calls(), before, "no VM was touched");
}

#[tokio::test(start_paused = true)]
async fn a_second_shared_restart_while_booting_is_refused() {
    let e = env();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.f.driver.set_delay(BOOT);
    restart_shared(&e, true).await.unwrap();
    assert_refused(restart_shared(&e, true).await, "restart_in_progress");
    tokio::time::sleep(BOOT * BOOT_CALLS).await;
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test(start_paused = true)]
async fn only_the_users_shared_vm_restarts() {
    let e = env();
    let own = isolated_vm(&e).await;
    let theirs = e.lifecycle.ensure_running(&shared(OTHER_USER)).await;
    let theirs = theirs.unwrap();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    restart_shared(&e, false).await.unwrap();
    tokio::time::sleep(BOOT).await;
    let calls = e.f.driver.calls().into_iter();
    let resets: Vec<_> = calls.filter(|c| c.op == "reset").collect();
    assert_eq!(resets.len(), 1);
    assert_eq!(resets[0].vm_id, vm.id);
    assert_eq!(row(&e, &isolated(USER, AGENT)).await, own);
    assert_eq!(row(&e, &shared(OTHER_USER)).await, theirs);
}
