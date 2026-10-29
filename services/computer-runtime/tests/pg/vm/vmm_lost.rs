//! A row that says RUNNING or PAUSED while the driver holds no VMM (the runtime restarted and
//! the guest did not survive) against Postgres: startup reconcile, use, and the idle sweep.

use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::VmDriver;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::store::VmRow;

use crate::common::pg::{env, seed, sweeping_all_vms, vms_undisturbed, Env};
use crate::common::shared;

use super::{events, set_claim};

const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

/// Starts a shared VM for a fresh user; returns `(user, row)`.
async fn running_vm(e: &Env) -> (String, VmRow) {
    let (user, _) = seed(&e.admin).await;
    let row = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    (user, row)
}

/// Starts a shared VM for a fresh user and pauses it; returns `(user, row)`.
async fn paused_vm(e: &Env) -> (String, VmRow) {
    let (user, row) = running_vm(e).await;
    e.lifecycle.sleep(&shared(&user)).await.unwrap();
    (user, row)
}

/// How many `op` driver calls were made for `row` (sweeps drive other rows too).
fn calls_of(e: &Env, row: &VmRow, op: &str) -> usize {
    let calls = e.driver.calls();
    calls
        .iter()
        .filter(|c| c.vm_id == row.id && c.op == op)
        .count()
}

async fn state(e: &Env, user: &str) -> VmState {
    e.lifecycle.status(&shared(user)).await.unwrap().state
}

/// Drops the VMM behind `row` while its row stays as it is, as a runtime restart does.
async fn lose_vmm(e: &Env, row: &VmRow) {
    e.driver.stop(&row.spec()).await.unwrap();
    assert!(!e.driver.has_vmm(&row.spec()).await.unwrap());
}

/// `(from, to)` of the `vmm_lost` events of the VM.
async fn lost_events(e: &Env, user: &str, vm_id: &str) -> Vec<(Option<String>, String)> {
    events(&e.admin, user, vm_id)
        .await
        .into_iter()
        .filter(|(_, _, reason)| reason == "vmm_lost")
        .map(|(from, to, _)| (from, to))
        .collect()
}

#[tokio::test]
async fn startup_reconcile_fails_a_running_row_without_a_vmm_and_leaves_paused_rows() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (run_user, run) = running_vm(&e).await;
    let (pause_user, pause) = paused_vm(&e).await;
    let (live_user, live) = running_vm(&e).await;
    lose_vmm(&e, &run).await;
    lose_vmm(&e, &pause).await;

    // The sweep covers every VM in the database, so other runs' rows may add to the count.
    assert!(e.lifecycle.reconcile_vmms().await >= 1);

    assert_eq!(state(&e, &run_user).await, VmState::Failed);
    assert_eq!(state(&e, &pause_user).await, VmState::Paused);
    assert_eq!(state(&e, &live_user).await, VmState::Running);
    assert_eq!(
        lost_events(&e, &run_user, &run.id).await,
        [(Some("running".into()), "failed".into())]
    );
    assert_eq!(lost_events(&e, &pause_user, &pause.id).await.len(), 0);
    assert_eq!(lost_events(&e, &live_user, &live.id).await.len(), 0);
}

#[tokio::test]
async fn ensure_running_on_a_running_row_without_a_vmm_resets_it() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = running_vm(&e).await;
    lose_vmm(&e, &row).await;

    let back = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert_eq!(back.id, row.id);
    assert!(matches!(back.state, VmState::Starting | VmState::Running));
    assert_eq!(e.driver.count("reset"), 1);
    assert!(e.driver.has_vmm(&row.spec()).await.unwrap());
    assert_eq!(
        lost_events(&e, &user, &row.id).await,
        [(Some("running".into()), "failed".into())]
    );
}

#[tokio::test]
async fn idle_tick_fails_a_running_row_without_a_vmm_instead_of_pausing_it() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = running_vm(&e).await;
    lose_vmm(&e, &row).await;

    e.clock.advance(TIMERS.pause_after);
    assert!(e.lifecycle.idle_tick(&TIMERS).await >= 1);

    assert_eq!(
        e.lifecycle.status(&shared(&user)).await.unwrap().state,
        VmState::Failed
    );
    assert_eq!(e.driver.count("pause"), 0);
    assert_eq!(
        lost_events(&e, &user, &row.id).await,
        [(Some("running".into()), "failed".into())]
    );
}

#[tokio::test]
async fn idle_tick_fails_a_paused_row_without_a_vmm_when_its_hibernate_fails() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = paused_vm(&e).await;
    lose_vmm(&e, &row).await;
    e.driver.fail_on("hibernate");

    e.clock.advance(TIMERS.hibernate_after);
    assert!(e.lifecycle.idle_tick(&TIMERS).await >= 1);

    assert_eq!(state(&e, &user).await, VmState::Failed);
    assert_eq!(calls_of(&e, &row, "hibernate"), 1);
    assert_eq!(
        lost_events(&e, &user, &row.id).await,
        [(Some("paused".into()), "failed".into())]
    );
}

#[tokio::test]
async fn idle_tick_hibernates_a_paused_row_without_a_vmm_when_the_hibernate_succeeds() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = paused_vm(&e).await;
    lose_vmm(&e, &row).await;

    e.clock.advance(TIMERS.hibernate_after);
    assert!(e.lifecycle.idle_tick(&TIMERS).await >= 1);

    assert_eq!(state(&e, &user).await, VmState::Hibernated);
    assert_eq!(calls_of(&e, &row, "hibernate"), 1);
    assert_eq!(lost_events(&e, &user, &row.id).await.len(), 0);
}

#[tokio::test]
async fn idle_tick_never_fails_a_hibernated_row_as_vmm_lost() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = paused_vm(&e).await;
    let paused = e.lifecycle.status(&shared(&user)).await.unwrap();
    e.lifecycle
        .advance(&paused, Transition::Hibernate)
        .await
        .unwrap();
    assert!(!e.driver.has_vmm(&row.spec()).await.unwrap());

    e.clock.advance(TIMERS.archive_after);
    e.lifecycle.idle_tick(&TIMERS).await;

    // The normal archive stage may retire it; vmm_lost never applies.
    assert_ne!(state(&e, &user).await, VmState::Failed);
    assert_eq!(lost_events(&e, &user, &row.id).await.len(), 0);
}

#[tokio::test]
async fn a_running_row_holding_a_live_claim_is_skipped_by_reconcile_and_idle_tick() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = running_vm(&e).await;
    lose_vmm(&e, &row).await;
    e.clock.advance(TIMERS.pause_after);
    let until = e.clock.now_secs() + 300;
    set_claim(&e.admin, &user, &row.id, "running", ("pause", until)).await;

    e.lifecycle.reconcile_vmms().await;
    e.lifecycle.idle_tick(&TIMERS).await;

    assert_eq!(state(&e, &user).await, VmState::Running);
    assert_eq!(e.driver.count("pause"), 0);
    assert_eq!(lost_events(&e, &user, &row.id).await.len(), 0);
}

#[tokio::test]
async fn idle_tick_keeps_a_paused_row_whose_failed_hibernate_left_a_snapshot() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = paused_vm(&e).await;
    lose_vmm(&e, &row).await;
    e.driver.fail_after("hibernate");

    e.clock.advance(TIMERS.hibernate_after);
    e.lifecycle.idle_tick(&TIMERS).await;

    // The snapshot exists, so a reset would delete it: the row is not failed.
    assert_eq!(state(&e, &user).await, VmState::Paused);
    assert_eq!(calls_of(&e, &row, "hibernate"), 1);
    assert_eq!(lost_events(&e, &user, &row.id).await.len(), 0);
    assert!(!e.driver.has_vmm(&row.spec()).await.unwrap());
    assert!(e.driver.has_snapshot(&row.spec()).await.unwrap());

    e.driver.succeed_on("hibernate");
    e.lifecycle.idle_tick(&TIMERS).await;

    assert_eq!(state(&e, &user).await, VmState::Hibernated);
    assert_eq!(calls_of(&e, &row, "hibernate"), 2);
    assert_eq!(lost_events(&e, &user, &row.id).await.len(), 0);
}

#[tokio::test]
async fn ensure_running_refuses_a_failed_row_that_has_a_snapshot_without_resetting_it() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = paused_vm(&e).await;
    // The guest is gone but a snapshot exists; the wake that tries to use it fails the row.
    e.driver.hibernate(&row.spec()).await.unwrap();
    e.driver.fail_on("resume");
    e.driver.fail_on("restore");
    assert!(e.lifecycle.ensure_running(&shared(&user)).await.is_err());
    e.driver.succeed_on("resume");
    e.driver.succeed_on("restore");
    assert_eq!(state(&e, &user).await, VmState::Failed);
    assert!(e.driver.has_snapshot(&row.spec()).await.unwrap());

    let refused = e
        .lifecycle
        .ensure_running(&shared(&user))
        .await
        .unwrap_err();

    assert_eq!(refused.code(), tonic::Code::FailedPrecondition);
    assert_eq!(calls_of(&e, &row, "reset"), 0);
    assert_eq!(state(&e, &user).await, VmState::Failed);
    assert!(e.driver.has_snapshot(&row.spec()).await.unwrap());
}

#[tokio::test]
async fn reconcile_leaves_a_running_row_without_a_vmm_that_has_a_snapshot() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else {
        return;
    };
    let (user, row) = running_vm(&e).await;
    // A hibernate that took effect while the row never left RUNNING.
    e.driver.hibernate(&row.spec()).await.unwrap();
    assert!(!e.driver.has_vmm(&row.spec()).await.unwrap());
    assert!(e.driver.has_snapshot(&row.spec()).await.unwrap());

    e.lifecycle.reconcile_vmms().await;

    assert_eq!(state(&e, &user).await, VmState::Running);
    assert_eq!(lost_events(&e, &user, &row.id).await.len(), 0);
}
