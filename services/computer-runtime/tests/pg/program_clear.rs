//! Clearing a VM's program owners after a cold boot, against Postgres: only the row's current
//! holder clears.

use computer_runtime::clock::Clock;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS as LEASE;
use computer_runtime::programs::{ProgramStore, PROGRAM_START_TRACK_S};
use computer_runtime::store::{Pending, VmOp, VmStore};

use crate::common::pg::{env, seed, vms_undisturbed, Env};
use crate::common::shared;

/// Sends the shared VM of `user` to HIBERNATED.
async fn hibernate(e: &Env, user: &str) {
    e.lifecycle.sleep(&shared(user)).await.unwrap();
    e.lifecycle.sleep(&shared(user)).await.unwrap();
}

/// The stale row is what a holder has after a stall, whether its call then answered or gave up.
#[tokio::test]
async fn a_stale_holder_clears_nothing_and_the_holder_that_took_over_clears() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    hibernate(&e, &user).await;
    let slept = e.store.get(&shared(&user)).await.unwrap().unwrap();
    let wake = Pending {
        op: VmOp::Wake,
        until: e.clock.now_secs() + LEASE,
    };
    let stale = e.store.claim(&slept, Some(wake)).await.unwrap().unwrap();

    e.clock.advance(LEASE + 1);
    let current = e.lifecycle.reset(&shared(&user)).await.unwrap();
    assert!(current.version > stale.version);
    let now = e.clock.now_secs();
    let until = now + PROGRAM_START_TRACK_S;
    let store = &e.store;
    store
        .record_owner(&current, &agent, now, until)
        .await
        .unwrap();
    store.end_start(&current, &agent).await.unwrap();

    store.clear_vm(&stale, now).await.unwrap();
    let owners = store.owners(&current).await.unwrap();
    assert_eq!(owners.len(), 1, "the live program keeps its row");
    assert_eq!(owners[0].starts_open, 0, "no start in flight kept it");

    store.clear_vm(&current, now).await.unwrap();
    assert_eq!(store.owners(&current).await.unwrap(), []);
}

#[tokio::test]
async fn a_restore_that_cold_boots_clears_the_rows_of_the_old_guest() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    hibernate(&e, &user).await;
    e.driver.set_renewal_due(&vm.id);
    let woke = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert_eq!(e.driver.count("restore"), 1);
    assert_eq!(e.store.owners(&woke).await.unwrap(), []);
}
