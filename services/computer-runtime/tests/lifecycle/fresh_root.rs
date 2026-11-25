//! `fresh_root_next`: which resets cold-boot on a fresh system disk. A Reset request and any
//! failure but a lost VMM ask for one; a cold boot that settles RUNNING clears the ask, and one
//! that fails keeps it.

use computer_runtime::clock::Clock;
use computer_runtime::driver::VmDriver;
use computer_runtime::machine::VmState;
use computer_runtime::settings::Change;
use computer_runtime::store::{Pending, VmOp, VmStore};

use crate::common::actions::env;
use crate::common::{isolated, shared, Fixture, AGENT, USER};
use crate::row_of;

/// Asserts the boots so far asked for these fresh disks and the row no longer asks for one.
fn assert_boots(f: &Fixture, fresh: &[bool]) {
    assert_eq!(f.driver.fresh_roots(), fresh);
    assert!(!row_of(&f.store).fresh_root_next);
}

#[tokio::test]
async fn a_first_provision_keeps_its_disk() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_boots(&f, &[false]);
}

#[tokio::test]
async fn a_reset_request_boots_fresh_and_clears_the_ask_once_running() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_boots(&f, &[false, true]);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_boots(&f, &[false, true]);
}

#[tokio::test]
async fn a_failed_boot_keeps_the_ask_for_the_next_reset() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.fail_on("reset");
    f.lifecycle.reset(&shared(USER)).await.unwrap_err();
    let failed = row_of(&f.store);
    assert_eq!(failed.state, VmState::Failed);
    assert!(failed.fresh_root_next);

    f.driver.succeed_on("reset");
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.fresh_roots().last(), Some(&true));
    assert!(!row_of(&f.store).fresh_root_next);
}

#[tokio::test]
async fn a_vm_failed_by_a_driver_error_is_reset_fresh() {
    let f = Fixture::new();
    f.driver.fail_on("start");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(row_of(&f.store).state, VmState::Failed);
    assert!(row_of(&f.store).fresh_root_next);

    f.driver.succeed_on("start");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.count("reset"), 1);
    assert_eq!(f.driver.fresh_roots().last(), Some(&true));
    assert!(!row_of(&f.store).fresh_root_next);
}

#[tokio::test]
async fn a_vm_failed_by_a_timeout_is_reset_fresh() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let expired = Pending {
        op: VmOp::Pause,
        until: f.clock.now_secs() - 1,
    };
    f.store.claim(&row, Some(expired)).await.unwrap().unwrap();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.count("reset"), 1);
    assert_boots(&f, &[false, true]);
}

#[tokio::test]
async fn a_vm_failed_by_a_lost_vmm_is_reset_on_its_disk() {
    let f = Fixture::strict();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.stop(&row_of(&f.store).spec()).await.unwrap();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.count("reset"), 1);
    assert_boots(&f, &[false, false]);
}

#[tokio::test]
async fn an_identity_renewal_keeps_the_disk() {
    let f = Fixture::strict();
    let vm = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.set_renewal_due(&vm.id);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.count("reset"), 1);
    assert_boots(&f, &[false, false]);
}

#[tokio::test]
async fn a_restart_to_apply_keeps_the_disk() {
    let e = env();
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
        .unwrap();
    e.lifecycle
        .restart_to_apply(USER, AGENT, false)
        .await
        .unwrap();
    assert_eq!(e.f.driver.count("reset"), 1);
    assert_boots(&e.f, &[false, false]);
}

/// The in-memory store applies the rule in `transition`: a `vmm_lost` failure neither sets the
/// flag nor clears one already set; any other failure sets it.
#[tokio::test]
async fn the_store_leaves_the_flag_alone_on_a_lost_vmm() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let now = f.clock.now_secs();
    let lost = f
        .store
        .transition(&row, VmState::Failed, "vmm_lost", now, false, None);
    let lost = lost.await.unwrap().unwrap();
    assert!(!lost.fresh_root_next);

    let marked = f.store.set_fresh_root_next(&lost, true).await.unwrap();
    let marked = marked.unwrap();
    let again = f
        .store
        .transition(&marked, VmState::Failed, "vmm_lost", now, false, None);
    assert!(again.await.unwrap().unwrap().fresh_root_next);

    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();
    let failed = f
        .store
        .transition(&row, VmState::Failed, "timeout", now, false, None);
    assert!(failed.await.unwrap().unwrap().fresh_root_next);
}

/// `root_tainted` (#900): set by `mark_root_tainted`, cleared only by a cold boot that settles
/// RUNNING on a fresh system disk. A wake, a failure and a boot that kept its disk leave it.
#[tokio::test]
async fn the_root_taint_survives_everything_but_a_fresh_disk_boot() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert!(!row.root_tainted);
    f.store.mark_root_tainted(&row).await.unwrap();
    assert!(row_of(&f.store).root_tainted);
    assert_eq!(
        row_of(&f.store).version,
        row.version,
        "no version bump: it cannot race the version-checked writers"
    );

    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert!(row_of(&f.store).root_tainted, "a wake keeps it");

    let now = f.clock.now_secs();
    let running = row_of(&f.store);
    let failed = f
        .store
        .transition(&running, VmState::Failed, "vmm_lost", now, false, None);
    let failed = failed.await.unwrap().unwrap();
    assert!(failed.root_tainted, "a failure keeps it");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert!(
        row_of(&f.store).root_tainted,
        "a vmm_lost reset keeps its disk, so it keeps the taint"
    );
    assert_eq!(f.driver.fresh_roots().last(), Some(&false));

    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(reset.state, VmState::Running);
    assert_eq!(f.driver.fresh_roots().last(), Some(&true));
    assert!(!reset.root_tainted, "a reset boots fresh and clears it");
    assert!(!row_of(&f.store).root_tainted);
}

#[tokio::test]
async fn a_failed_fresh_boot_keeps_the_root_taint() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.store.mark_root_tainted(&row).await.unwrap();
    f.driver.fail_on("reset");
    f.lifecycle.reset(&shared(USER)).await.unwrap_err();
    assert_eq!(row_of(&f.store).state, VmState::Failed);
    assert!(row_of(&f.store).root_tainted);

    f.driver.succeed_on("reset");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.fresh_roots().last(), Some(&true));
    assert!(
        !row_of(&f.store).root_tainted,
        "the next fresh boot clears it"
    );
}
