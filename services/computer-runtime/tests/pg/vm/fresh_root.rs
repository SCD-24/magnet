//! `computer.vm.fresh_root_next` against Postgres: false by default, set and cleared by the
//! store, set by a failure in the same write, and left alone by a `vmm_lost` failure.

use computer_runtime::clock::Clock;
use computer_runtime::machine::VmState;
use computer_runtime::store::VmStore;

use crate::common::pg::{env, seed, vms_undisturbed};
use crate::common::shared;

#[tokio::test]
async fn the_flag_defaults_false_and_is_set_and_cleared() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let row = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert!(!row.fresh_root_next);

    let set = e.store.set_fresh_root_next(&row, true).await.unwrap();
    let set = set.unwrap();
    assert!(set.fresh_root_next);
    assert_eq!(set.version, row.version + 1);
    assert!(e
        .store
        .set_fresh_root_next(&row, true)
        .await
        .unwrap()
        .is_none());

    let cleared = e.store.set_fresh_root_next(&set, false).await.unwrap();
    assert!(!cleared.unwrap().fresh_root_next);
}

#[tokio::test]
async fn a_failure_sets_the_flag_but_a_lost_vmm_neither_sets_nor_clears_it() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let row = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let now = e.clock.now_secs();

    let lost = e
        .store
        .transition(&row, VmState::Failed, "vmm_lost", now, false, None);
    let lost = lost.await.unwrap().unwrap();
    assert!(!lost.fresh_root_next);
    let set = e.store.set_fresh_root_next(&lost, true).await.unwrap();
    let set = set.unwrap();
    let again = e
        .store
        .transition(&set, VmState::Failed, "vmm_lost", now, false, None);
    assert!(again.await.unwrap().unwrap().fresh_root_next);

    let booted = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert_eq!(booted.state, VmState::Running);
    assert!(
        !booted.fresh_root_next,
        "a cold boot that settles RUNNING clears it"
    );
    let failed = e
        .store
        .transition(&booted, VmState::Failed, "timeout", now, false, None);
    let failed = failed.await.unwrap().unwrap();
    assert!(failed.fresh_root_next);
    let stored = e.lifecycle.status(&shared(&user)).await.unwrap();
    assert!(stored.fresh_root_next);
}

#[tokio::test]
async fn the_root_taint_is_set_without_a_version_bump_and_only_a_fresh_disk_boot_clears_it() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let row = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert!(!row.root_tainted);

    e.store.mark_root_tainted(&row).await.unwrap();
    e.store.mark_root_tainted(&row).await.unwrap();
    let tainted = e.lifecycle.status(&shared(&user)).await.unwrap();
    assert!(tainted.root_tainted);
    assert_eq!(
        tainted.version, row.version,
        "no version bump, so the stale row still writes"
    );

    // A boot that settles RUNNING but kept its disk (no fresh_root_next) keeps the taint.
    let now = e.clock.now_secs();
    let starting = e
        .store
        .transition(&tainted, VmState::Starting, "reset", now, false, None);
    let starting = starting.await.unwrap().unwrap();
    let kept = e
        .store
        .transition(&starting, VmState::Running, "started", now, true, None);
    assert!(kept.await.unwrap().unwrap().root_tainted);

    // A Reset asks for a fresh disk; the boot that follows clears the taint. A wake does not.
    let asked = e
        .store
        .set_fresh_root_next(&kept_row(&e, &user).await, true)
        .await;
    let asked = asked.unwrap().unwrap();
    let woke = e
        .store
        .transition(&asked, VmState::Running, "wake", now, true, None);
    assert!(woke.await.unwrap().unwrap().root_tainted);
    let row = kept_row(&e, &user).await;
    let started = e
        .store
        .transition(&row, VmState::Running, "started", now, true, None);
    let started = started.await.unwrap().unwrap();
    assert!(!started.root_tainted);
    assert!(!started.fresh_root_next);

    // A failure leaves it set.
    e.store.mark_root_tainted(&started).await.unwrap();
    let current = kept_row(&e, &user).await;
    let failed = e
        .store
        .transition(&current, VmState::Failed, "timeout", now, false, None);
    assert!(failed.await.unwrap().unwrap().root_tainted);
}

async fn kept_row(e: &crate::common::pg::Env, user: &str) -> computer_runtime::store::VmRow {
    e.lifecycle.status(&shared(user)).await.unwrap()
}

#[tokio::test]
async fn a_taint_for_a_vm_that_is_not_there_is_an_error() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let row = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let ghost = computer_runtime::store::VmRow {
        id: "01ARZ3NDEKTSV4RRFFQ69G5FCF".into(),
        ..row
    };
    assert!(e.store.mark_root_tainted(&ghost).await.is_err());
}
