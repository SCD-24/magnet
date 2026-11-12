//! Deleting an agent's own (isolated) VM: refusals, idempotency, the cold tier and races.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::common::{isolated, shared, Fixture, TimedFixture, AGENT, IMAGE, T0, USER};
use async_trait::async_trait;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::{DeleteReason, VmState};
use computer_runtime::settings::{Change, Settings, SettingsStore};
use computer_runtime::store::{StoreError, VmDeleted, VmStore};
use tonic::Code;

use crate::wake_sleep::recording_forgets;
use crate::{assert_busy, row_of, LEASE};

/// The agent's first settings, with `isolated`.
fn first(isolated: bool) -> Change {
    Change {
        isolated,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    }
}

/// Saves `isolated` as the agent's first settings.
async fn save_isolated(f: &Fixture, isolated: bool) {
    f.lifecycle
        .update_settings(USER, AGENT, &first(isolated))
        .await
        .unwrap();
}

/// Settings over `MemStore` that switch the agent to its own computer right after the first
/// read answers: the user flips it back between a delete's check and its destroy.
struct FlipAfterFirstRead {
    store: Arc<dyn SettingsStore>,
    flipped: AtomicBool,
}

#[async_trait]
impl SettingsStore for FlipAfterFirstRead {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError> {
        let read = self.store.get(user_id, agent_id).await;
        if !self.flipped.swap(true, Ordering::SeqCst) {
            self.store.save(user_id, agent_id, &first(true), T0).await?;
        }
        read
    }

    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        now: i64,
    ) -> Result<Option<Settings>, StoreError> {
        self.store.save(user_id, agent_id, change, now).await
    }

    async fn set_size_failure(
        &self,
        user_id: &str,
        agent_id: &str,
        failure: Option<computer_runtime::size::SizeFailure>,
    ) -> Result<(), StoreError> {
        self.store
            .set_size_failure(user_id, agent_id, failure)
            .await
    }

    async fn shared_root_agents(&self, user_id: &str) -> Result<Vec<String>, StoreError> {
        self.store.shared_root_agents(user_id).await
    }
}

/// Starts the agent's own VM; returns its id.
async fn own_vm(f: &Fixture) -> String {
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap()
        .id
}

#[allow(clippy::result_large_err)]
async fn delete(f: &Fixture, reason: DeleteReason) -> Result<Option<String>, tonic::Status> {
    f.lifecycle.delete_own_computer(USER, AGENT, reason).await
}

fn deleted(vm_id: &str, reason: DeleteReason) -> VmDeleted {
    VmDeleted {
        vm_id: vm_id.into(),
        user_id: USER.into(),
        agent_id: AGENT.into(),
        reason,
        at: T0,
    }
}

#[tokio::test]
async fn unused_is_refused_while_the_settings_are_isolated() {
    let f = Fixture::new();
    save_isolated(&f, true).await;
    own_vm(&f).await;

    let err = delete(&f, DeleteReason::Unused).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "own_computer_in_use")
    );
    assert_eq!(f.store.rows().len(), 1);
    assert_eq!(f.driver.count("destroy"), 0);
}

#[tokio::test]
async fn no_own_vm_is_success_every_time_and_never_touches_the_shared_vm() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    for _ in 0..2 {
        assert_eq!(delete(&f, DeleteReason::Unused).await.unwrap(), None);
    }
    assert_eq!(f.store.rows().len(), 1, "the shared VM stays");
    assert_eq!(f.driver.count("destroy"), 0);
    assert_eq!(f.store.deleted_events(), vec![]);
}

#[tokio::test]
async fn unused_destroys_the_vm_deletes_the_row_and_records_one_event() {
    let f = Fixture::new();
    let vm_id = own_vm(&f).await;

    assert_eq!(
        delete(&f, DeleteReason::Unused).await.unwrap(),
        Some(vm_id.clone())
    );
    assert_eq!(f.driver.count("destroy"), 1);
    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(
        f.store.deleted_events(),
        vec![deleted(&vm_id, DeleteReason::Unused)]
    );
    // A second delete finds nothing.
    assert_eq!(delete(&f, DeleteReason::Unused).await.unwrap(), None);
    assert_eq!(f.driver.count("destroy"), 1);
}

#[tokio::test]
async fn agent_deleted_removes_the_vm_and_the_settings() {
    let f = Fixture::new();
    save_isolated(&f, true).await;
    let vm_id = own_vm(&f).await;

    let got = delete(&f, DeleteReason::AgentDeleted).await.unwrap();
    assert_eq!(got, Some(vm_id.clone()));
    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(
        f.lifecycle.settings(USER, AGENT).await.unwrap(),
        Settings::DEFAULT
    );
    assert_eq!(
        f.store.deleted_events(),
        vec![deleted(&vm_id, DeleteReason::AgentDeleted)]
    );
}

#[tokio::test]
async fn agent_deleted_without_a_vm_still_removes_the_settings() {
    let f = Fixture::new();
    save_isolated(&f, true).await;

    assert_eq!(delete(&f, DeleteReason::AgentDeleted).await.unwrap(), None);
    assert_eq!(
        f.lifecycle.settings(USER, AGENT).await.unwrap(),
        Settings::DEFAULT
    );
    assert_eq!(f.store.deleted_events(), vec![]);
}

/// The row delete, the settings delete and the event are one write: a stale version changes
/// none of them.
#[tokio::test]
async fn a_stale_row_delete_keeps_the_row_the_settings_and_records_nothing() {
    let f = Fixture::new();
    save_isolated(&f, true).await;
    own_vm(&f).await;
    let mut stale = row_of(&f.store);
    stale.version -= 1;

    let removed = f
        .store
        .delete_vm(&stale, DeleteReason::AgentDeleted, T0)
        .await
        .unwrap();
    assert!(!removed);
    assert_eq!(f.store.rows().len(), 1);
    assert!(f.lifecycle.settings(USER, AGENT).await.unwrap().isolated);
    assert_eq!(f.store.deleted_events(), vec![]);
}

#[tokio::test]
async fn an_unavailable_cold_tier_leaves_the_vm_claimable_and_a_retry_succeeds() {
    let f = Fixture::new();
    let vm_id = own_vm(&f).await;
    f.driver.fail_cold_tier_on("destroy");

    let err = delete(&f, DeleteReason::Unused).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "cold_tier_unavailable")
    );
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.store.deleted_events(), vec![]);

    f.driver.succeed_on("destroy");
    assert_eq!(
        delete(&f, DeleteReason::Unused).await.unwrap(),
        Some(vm_id.clone())
    );
    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(
        f.store.deleted_events(),
        vec![deleted(&vm_id, DeleteReason::Unused)]
    );
}

#[tokio::test]
async fn any_other_destroy_failure_is_a_driver_failure_and_leaves_the_vm_claimable() {
    let f = Fixture::new();
    own_vm(&f).await;
    f.driver.fail_on("destroy");

    let err = delete(&f, DeleteReason::Unused).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_failed")
    );
    assert_eq!(row_of(&f.store).pending, None);
    assert_eq!(f.store.deleted_events(), vec![]);
}

#[tokio::test]
async fn ensure_running_after_a_delete_creates_a_fresh_vm() {
    let f = Fixture::new();
    let old = own_vm(&f).await;
    delete(&f, DeleteReason::Unused).await.unwrap();

    let fresh = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_ne!(fresh.id, old);
    assert_eq!(fresh.state, VmState::Running);
}

#[tokio::test(start_paused = true)]
async fn a_delete_during_an_inflight_ensure_running_is_busy() {
    let f = Fixture::new();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let ensure = tokio::spawn(async move { lc.ensure_running(&isolated(USER, AGENT)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;

    assert_busy(&delete(&f, DeleteReason::Unused).await.unwrap_err());
    assert_eq!(ensure.await.unwrap().unwrap().state, VmState::Running);
    assert_eq!(f.driver.count("destroy"), 0);
    assert_eq!(f.store.deleted_events(), vec![]);
}

/// The agent is switched back to its own computer after an `Unused` delete checked the
/// settings: the delete re-reads them under its claim, releases the claim and destroys nothing.
#[tokio::test]
async fn unused_rechecks_the_settings_under_its_claim_and_keeps_a_vm_now_in_use() {
    let f = Fixture::new();
    own_vm(&f).await;
    let flip = FlipAfterFirstRead {
        store: f.store.clone(),
        flipped: AtomicBool::new(false),
    };
    let lc = Lifecycle::new(
        f.store.clone(),
        f.driver.clone(),
        f.clock.clone(),
        IMAGE.into(),
    )
    .with_settings(Arc::new(flip));

    let err = lc
        .delete_own_computer(USER, AGENT, DeleteReason::Unused)
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "own_computer_in_use")
    );
    assert_eq!(f.driver.count("destroy"), 0);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.store.deleted_events(), vec![]);
}

/// A destroy that hangs past its deadline is abandoned as every driver call is: the VM is
/// failed with its claim released, no deletion is recorded, and a retried delete succeeds.
#[tokio::test(start_paused = true)]
async fn a_destroy_past_its_deadline_fails_the_vm_and_a_retry_deletes_it() {
    let f = TimedFixture::new();
    let vm_id = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap()
        .id;
    f.driver.set_delay(Duration::from_secs(4 * LEASE));

    let err = f
        .lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::Unused)
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_timeout")
    );
    assert_failed_then_retry_deletes(&f, &vm_id).await;
}

/// A destroy whose holder stops renewing loses its lease: the VM is failed with its claim
/// released, no deletion is recorded, and a retried delete succeeds.
#[tokio::test(start_paused = true)]
async fn a_destroy_that_loses_its_lease_fails_the_vm_and_a_retry_deletes_it() {
    let f = TimedFixture::new();
    let vm_id = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap()
        .id;
    f.driver.set_delay(Duration::from_secs(LEASE));
    let lc = f.lifecycle.clone();
    let delete = tokio::spawn(async move {
        lc.delete_own_computer(USER, AGENT, DeleteReason::Unused)
            .await
    });
    tokio::time::sleep(Duration::from_secs(1)).await;
    // The holder's renewals stop (the clock jumps past its lease before its first renewal).
    f.clock.advance(LEASE.try_into().unwrap());

    let err = delete.await.unwrap().unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Aborted, "lease_lost"));
    assert_failed_then_retry_deletes(&f, &vm_id).await;
}

/// The VM is FAILED and unclaimed with no deletion recorded; a retried delete removes it.
async fn assert_failed_then_retry_deletes(f: &TimedFixture, vm_id: &str) {
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(f.store.deleted_events(), vec![]);

    f.driver.set_delay(Duration::ZERO);
    let got = f
        .lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::Unused)
        .await
        .unwrap();
    assert_eq!(got.as_deref(), Some(vm_id));
    assert_eq!(f.store.rows(), vec![]);
    assert_eq!(f.store.deleted_events().len(), 1);
}

/// Both delete reasons drop the VM's cached daemon channel and digest once it is claimed.
#[tokio::test]
async fn a_delete_forgets_the_deleted_vms_guest() {
    for reason in [DeleteReason::Unused, DeleteReason::AgentDeleted] {
        let (f, desktops) = recording_forgets(Fixture::new());
        let vm_id = own_vm(&f).await;
        let before = desktops.forgotten().len();

        delete(&f, reason).await.unwrap();
        assert_eq!(desktops.forgotten()[before..], [vm_id], "{reason:?}");
    }
}
