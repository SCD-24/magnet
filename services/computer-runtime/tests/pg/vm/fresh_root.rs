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
