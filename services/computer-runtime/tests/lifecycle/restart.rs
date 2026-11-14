//! `RestartToApply`: refused while it would hurt running work on the VM, for any agent on it, and
//! otherwise a cold boot at the stored size.

#![allow(clippy::result_large_err)]

use std::time::Duration;

use computer_runtime::control::Action;
use computer_runtime::driver::VmDriver;
use computer_runtime::machine::VmState;
use computer_runtime::programs::ProgramStore;
use computer_runtime::settings::{Change, SettingsStore};
use computer_runtime::size::{SizeFailure, SizeRequest};
use computer_runtime::store::VmStore;
use tonic::Code;

use crate::common::actions::{env, Env};
use crate::common::{isolated, shared, Fixture, AGENT, T0, USER};
use crate::wake_sleep::syncs;

const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
/// How long each fake driver call of a slow boot takes: far past the Platform API's 5 s deadline.
const BOOT: Duration = Duration::from_secs(60);
/// Driver calls a slow boot waits out, with room to spare, before it settles.
const BOOT_CALLS: u32 = 4;
const BIG: SizeRequest = SizeRequest {
    vcpus: Some(4),
    mem_mib: None,
    workspace_gib: None,
};

async fn isolated_vm(e: &Env<Fixture>) -> computer_runtime::store::VmRow {
    let change = Change {
        isolated: true,
        size: BIG,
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

async fn restart(e: &Env<Fixture>, confirm: bool) -> Result<(), tonic::Status> {
    e.lifecycle
        .restart_to_apply(USER, AGENT, confirm)
        .await
        .map(|_| ())
}

fn assert_refused(result: Result<(), tonic::Status>, message: &str) {
    let refused = result.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::FailedPrecondition, message)
    );
}

/// Records a program of `agent` on `vm`, ended as a start the daemon answered.
async fn program(e: &Env<Fixture>, vm: &computer_runtime::store::VmRow, agent: &str) {
    e.programs.record_owner(vm, agent, T0, T0).await.unwrap();
    e.programs.end_start(vm, agent).await.unwrap();
    e.desktops.run_program(&vm.id, agent, "web");
}

#[tokio::test]
async fn a_restart_cold_boots_at_the_stored_size_keeping_the_vm() {
    let e = env();
    let vm = isolated_vm(&e).await;
    let row = e
        .lifecycle
        .restart_to_apply(USER, AGENT, false)
        .await
        .unwrap();
    assert_eq!(row.id, vm.id);
    assert_eq!(e.f.driver.count("reset"), 1);
    assert_eq!(e.f.driver.boots()[1].unwrap().vcpus, Some(4));
}

/// A restart of a RUNNING VM flushes its guest's filesystems before the reset deletes its
/// snapshot; one of a PAUSED VM has no running guest and syncs nothing more than its pause did.
#[tokio::test]
async fn a_restart_syncs_the_guest_filesystems_only_of_a_running_vm() {
    let e = env();
    isolated_vm(&e).await;
    restart(&e, false).await.unwrap();
    assert_eq!(syncs(&e.desktops), 1, "restart of a running VM");

    e.lifecycle.sleep(&isolated(USER, AGENT)).await.unwrap();
    assert_eq!(syncs(&e.desktops), 2, "the pause");
    restart(&e, false).await.unwrap();
    assert_eq!(e.f.driver.count("reset"), 2);
    assert_eq!(syncs(&e.desktops), 2, "restart of a paused VM");
}

/// The detached restart (the RPC's) answers once the reset is claimed, with the boot still running
/// on its own task, and a second restart meanwhile is refused instead of booting the VM again.
#[tokio::test(start_paused = true)]
async fn a_detached_restart_answers_once_claimed_and_refuses_another_while_booting() {
    let e = env();
    let vm = isolated_vm(&e).await;
    e.f.driver.set_delay(BOOT);

    let claimed = e
        .lifecycle
        .restart_detached(USER.into(), AGENT.into(), false)
        .await
        .unwrap();

    assert_eq!((&claimed.id, claimed.state), (&vm.id, VmState::Starting));
    assert_eq!(e.f.driver.count("reset"), 0, "the boot still runs");
    assert_refused(restart(&e, true).await, "restart_in_progress");
    tokio::time::sleep(BOOT * BOOT_CALLS).await;
    assert_eq!(e.f.driver.count("reset"), 1);
    let row = e.lifecycle.status(&isolated(USER, AGENT)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
}

#[tokio::test]
async fn no_vm_answers_not_found_and_boots_nothing() {
    let e = env();
    let refused = restart(&e, true).await.unwrap_err();
    assert_eq!(refused.code(), Code::NotFound);
    assert_eq!(e.f.driver.calls(), vec![]);
    assert_eq!(e.f.store.rows(), vec![]);
}

#[tokio::test]
async fn another_users_agent_does_nothing_to_that_users_vm_or_the_callers() {
    let e = env();
    e.f.store.add_agent(OTHER_USER, OTHER_AGENT);
    let theirs = isolated(OTHER_USER, OTHER_AGENT);
    let change = Change {
        isolated: true,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(OTHER_USER, OTHER_AGENT, &change)
        .await
        .unwrap();
    e.lifecycle.ensure_running(&theirs).await.unwrap();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let before = e.f.driver.calls();

    let refused = e
        .lifecycle
        .restart_to_apply(USER, OTHER_AGENT, true)
        .await
        .unwrap_err();

    assert_eq!(refused.code(), Code::NotFound);
    assert_eq!(e.f.driver.calls(), before, "no VM was touched");
}

#[tokio::test]
async fn a_lock_in_any_state_but_the_agents_refuses() {
    let e = env();
    isolated_vm(&e).await;
    let control = &e.lifecycle.control;
    for steps in [
        vec![Action::TakeOver],
        vec![Action::TakeOver, Action::ViewerGone],
        vec![Action::Request],
    ] {
        for action in &steps {
            control.apply(USER, AGENT, *action, None).await.unwrap();
        }
        assert_refused(restart(&e, true).await, "restart_input_held");
        control
            .apply(USER, AGENT, Action::HandBack, None)
            .await
            .unwrap();
    }
    assert_eq!(e.f.driver.count("reset"), 0);
    restart(&e, true).await.unwrap();
}

#[tokio::test]
async fn the_lock_of_another_agent_on_the_vm_refuses_too() {
    let e = env();
    e.f.store.add_agent(USER, OTHER_AGENT);
    e.locks.add_agent(USER, OTHER_AGENT);
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.f.store.open_desktop(&vm, AGENT).await.unwrap();
    e.f.store.open_desktop(&vm, OTHER_AGENT).await.unwrap();
    e.lifecycle
        .control
        .apply(USER, OTHER_AGENT, Action::TakeOver, None)
        .await
        .unwrap();

    assert_refused(restart(&e, true).await, "restart_input_held");
    assert_eq!(e.f.driver.count("reset"), 0);
}

#[tokio::test]
async fn an_unfinished_task_of_any_agent_on_the_vm_refuses() {
    let e = env();
    let vm = isolated_vm(&e).await;
    e.programs
        .record_owner(&vm, OTHER_AGENT, T0, T0)
        .await
        .unwrap();
    e.programs.set_unfinished(OTHER_AGENT, true);

    assert_refused(restart(&e, true).await, "restart_tasks_unfinished");

    e.programs.set_unfinished(OTHER_AGENT, false);
    e.programs.set_unfinished(AGENT, true);
    assert_refused(restart(&e, true).await, "restart_tasks_unfinished");
    assert_eq!(e.f.driver.count("reset"), 0);
}

#[tokio::test]
async fn running_programs_refuse_until_the_caller_confirms() {
    let e = env();
    let vm = isolated_vm(&e).await;
    program(&e, &vm, AGENT).await;

    assert_refused(restart(&e, false).await, "restart_programs_running");
    assert_eq!(e.f.driver.count("reset"), 0);

    restart(&e, true).await.unwrap();
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test]
async fn a_daemon_that_cannot_say_counts_as_running_and_so_does_a_sleeping_vm() {
    let e = env();
    let vm = isolated_vm(&e).await;
    program(&e, &vm, AGENT).await;
    e.desktops.exit_programs(AGENT);
    e.desktops.fail_on("has_running_programs");
    assert_refused(restart(&e, false).await, "restart_programs_running");

    e.lifecycle.sleep(&isolated(USER, AGENT)).await.unwrap();
    assert_refused(restart(&e, false).await, "restart_programs_running");
    assert_eq!(e.f.driver.count("reset"), 0);
}

#[tokio::test]
async fn owners_whose_programs_ended_do_not_refuse() {
    let e = env();
    let vm = isolated_vm(&e).await;
    program(&e, &vm, AGENT).await;
    e.desktops.exit_programs(AGENT);
    restart(&e, false).await.unwrap();
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test]
async fn a_restart_clears_a_recorded_failure_and_tries_the_size_again() {
    let e = env();
    let change = Change {
        isolated: true,
        size: BIG,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();
    e.f.store
        .set_size_failure(USER, AGENT, Some(SizeFailure::BootFailed))
        .await
        .unwrap();
    let key = isolated(USER, AGENT);
    e.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!(e.f.driver.boots()[0].unwrap().vcpus, None, "fell back");

    restart(&e, false).await.unwrap();

    assert_eq!(e.f.driver.boots()[1].unwrap().vcpus, Some(4));
    let settings = e.lifecycle.settings(USER, AGENT).await.unwrap();
    assert_eq!(settings.size_failure, None);
    let row = e.lifecycle.status(&key).await.unwrap();
    assert!(e.f.driver.has_vmm(&row.spec()).await.unwrap());
}

#[tokio::test]
async fn the_view_counts_the_agents_and_programs_on_the_vm() {
    let e = env();
    let settings = e.lifecycle.settings(USER, AGENT).await.unwrap();
    let none = e
        .lifecycle
        .settings_view(USER, AGENT, settings, true)
        .await
        .unwrap();
    assert_eq!((none.agents_on_vm, none.programs_running), (0, false));

    let vm = isolated_vm(&e).await;
    let settings = e.lifecycle.settings(USER, AGENT).await.unwrap();
    let idle = e
        .lifecycle
        .settings_view(USER, AGENT, settings, true)
        .await
        .unwrap();
    assert_eq!((idle.agents_on_vm, idle.programs_running), (1, false));
    assert_eq!(idle.booted, vm.booted);

    program(&e, &vm, OTHER_AGENT).await;
    let busy = e
        .lifecycle
        .settings_view(USER, AGENT, settings, true)
        .await
        .unwrap();
    assert_eq!((busy.agents_on_vm, busy.programs_running), (2, true));
}
