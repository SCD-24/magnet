//! A VM settles RUNNING only once its daemon answers (`DesktopDriver::ready`): on start and
//! on every wake, and a daemon that never answers fails the VM.

use std::time::Duration;

use crate::common::actions::{request, run, timed_env, Env};
use crate::common::{shared, TimedFixture, USER};
use crate::row_of;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS as LEASE;
use computer_runtime::machine::{Transition, VmState};
use tonic::Code;

/// A timed env whose shared VM ran, then slept `sleeps` times (3 also archives it).
async fn asleep(sleeps: usize) -> Env<TimedFixture> {
    let e = timed_env(LEASE);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    for _ in 0..sleeps.min(2) {
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
    }
    if sleeps > 2 {
        let row = e.lifecycle.status(&shared(USER)).await.unwrap();
        e.lifecycle
            .advance(&row, Transition::Archive)
            .await
            .unwrap();
    }
    e
}

#[tokio::test(start_paused = true)]
async fn a_vm_is_running_only_after_its_daemon_answers() {
    let e = timed_env(LEASE);
    e.desktops.set_ready_delay(Duration::from_secs(10));
    let lc = e.lifecycle.clone();
    let start = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(5)).await;
    // The driver's start is done; the daemon has not answered.
    assert_eq!(e.f.driver.count("start"), 1);
    let row = row_of(&e.f.store);
    assert_eq!(row.state, VmState::Starting);
    assert!(row.pending.is_some());

    assert_eq!(start.await.unwrap().unwrap().state, VmState::Running);
    assert_eq!(row_of(&e.f.store).state, VmState::Running);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_never_answers_fails_the_vm_and_only_reset_recovers() {
    let e = timed_env(LEASE);
    e.desktops.fail_on("ready");
    let err = e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(row_of(&e.f.store).state, VmState::Failed);

    e.desktops.succeed_on("ready");
    let err = e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    let row = e.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test(start_paused = true)]
async fn a_wake_from_each_sleep_state_waits_for_the_daemon_and_fails_without_it() {
    for (sleeps, driver_op) in [(1, "resume"), (2, "restore"), (3, "restore_archived")] {
        let e = asleep(sleeps).await;
        e.desktops.set_ready_delay(Duration::from_secs(10));
        let lc = e.lifecycle.clone();
        let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert_eq!(e.f.driver.count(driver_op), 1, "{driver_op}");
        assert_ne!(row_of(&e.f.store).state, VmState::Running, "{driver_op}");
        assert_eq!(wake.await.unwrap().unwrap().state, VmState::Running);

        let e = asleep(sleeps).await;
        e.desktops.fail_on("ready");
        let err = e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
        assert_eq!(err.code(), Code::Unavailable, "{driver_op}");
        let row = row_of(&e.f.store);
        // From ARCHIVED too: the restore landed (the archive is gone, a VMM runs), so the VM
        // is FAILED for Retire or reset to clean up, not left ARCHIVED.
        assert_eq!(
            (row.state, row.pending),
            (VmState::Failed, None),
            "{driver_op}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn waiting_for_running_answers_vm_not_ready_while_the_daemon_is_pending() {
    let e = timed_env(12);
    e.desktops.set_ready_delay(Duration::from_secs(20));
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "vm_not_ready")
    );
    assert_ne!(row_of(&e.f.store).state, VmState::Running);
}
