//! A restore that cold-boots because its snapshot was unusable appends one
//! `computer.restore_fell_back` event `{vm_id, reason}` (migration 0340); the routine identity
//! renewal, a restore of the guest and a failed append change nothing for the wake.

use std::sync::Arc;

use async_trait::async_trait;
use computer_runtime::driver::ColdBootReason;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::Transition;
use computer_runtime::machine::VmState;
use computer_runtime::store::{StoreError, VmRow};
use computer_runtime::vm_programs::{
    MemVmPrograms, VmProgram, VmProgramStore, RESTORE_FELL_BACK_EVENT,
};
use serde_json::{json, Value};

use crate::common::actions::{env, start_web, Env};
use crate::common::{shared, Fixture, USER};

/// Every reason a snapshot restore falls back for, each one reported.
const FALLBACKS: [ColdBootReason; 5] = [
    ColdBootReason::NoSnapshot,
    ColdBootReason::SnapshotRefused,
    ColdBootReason::SnapshotRejected,
    ColdBootReason::AfterConsume,
    ColdBootReason::OwnerMismatch,
];

/// The `computer.restore_fell_back` payloads appended so far.
fn fell_back(e: &Env<Fixture>) -> Vec<Value> {
    let events = e.vm_programs.events();
    let kept = events
        .into_iter()
        .filter(|(t, _)| t == RESTORE_FELL_BACK_EVENT);
    kept.map(|(_, payload)| payload).collect()
}

/// Puts the shared VM to sleep until it holds a snapshot, or (`archived`) is in cold storage.
async fn asleep(e: &Env<Fixture>, archived: bool) -> VmRow {
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    let mut row = e.lifecycle.status(&shared(USER)).await.unwrap();
    if archived {
        e.lifecycle
            .advance(&row, Transition::Archive)
            .await
            .unwrap();
        row = e.lifecycle.status(&shared(USER)).await.unwrap();
    }
    row
}

#[tokio::test]
async fn a_fallback_cold_boot_appends_one_event_with_the_vm_and_the_reason_only() {
    for archived in [false, true] {
        for reason in FALLBACKS {
            let e = env();
            let row = asleep(&e, archived).await;
            e.f.driver.set_snapshot_unusable(&row.id, reason);
            let up = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
            let case = format!("archived={archived} {}", reason.as_str());
            assert_eq!(up.state, VmState::Running, "{case}");
            let payload = json!({ "vm_id": row.id, "reason": reason.as_str() });
            assert_eq!(fell_back(&e), [payload], "{case}");
        }
    }
}

#[tokio::test]
async fn an_identity_renewal_cold_boot_appends_nothing() {
    for archived in [false, true] {
        let e = env();
        let row = asleep(&e, archived).await;
        e.f.driver.set_renewal_due(&row.id);
        e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(fell_back(&e), Vec::<Value>::new(), "archived={archived}");
    }
}

#[tokio::test]
async fn a_restore_of_the_guest_appends_nothing() {
    for archived in [false, true] {
        let e = env();
        asleep(&e, archived).await;
        e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(fell_back(&e), Vec::<Value>::new(), "archived={archived}");
    }
}

#[tokio::test]
async fn a_fallback_reports_once_and_the_next_wake_reports_nothing() {
    let e = env();
    let row = asleep(&e, false).await;
    e.f.driver
        .set_snapshot_unusable(&row.id, ColdBootReason::SnapshotRejected);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(fell_back(&e).len(), 1);
}

#[tokio::test]
async fn a_fallback_still_forgets_the_programs_and_reports_beside_it() {
    let e = env();
    start_web(&e).await;
    let row = asleep(&e, false).await;
    e.f.driver
        .set_snapshot_unusable(&row.id, ColdBootReason::AfterConsume);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(e.programs.rows(), vec![]);
    assert_eq!(fell_back(&e).len(), 1);
}

/// A program store whose fallback event cannot be appended.
struct Failing(MemVmPrograms);

#[async_trait]
impl VmProgramStore for Failing {
    async fn record_program(&self, row: &VmProgram) -> Result<(), StoreError> {
        self.0.record_program(row).await
    }
    async fn forget_program(&self, vm: &VmRow, agent: &str, name: &str) -> Result<(), StoreError> {
        self.0.forget_program(vm, agent, name).await
    }
    async fn list_programs(&self, vm: &VmRow) -> Result<Vec<VmProgram>, StoreError> {
        self.0.list_programs(vm).await
    }
    async fn bump_restart(
        &self,
        vm: &VmRow,
        agent: &str,
        name: &str,
        now: i64,
    ) -> Result<bool, StoreError> {
        self.0.bump_restart(vm, agent, name, now).await
    }
    async fn append_programs_restored(&self, vm: &VmRow, p: &Value) -> Result<(), StoreError> {
        self.0.append_programs_restored(vm, p).await
    }
    async fn append_restore_fell_back(&self, _: &VmRow, _: &Value) -> Result<(), StoreError> {
        Err(StoreError::Backend("down".into()))
    }
}

/// The audit event is best effort: the guest is already up, so a lost append is logged and the
/// wake still ends RUNNING.
#[tokio::test]
async fn a_lost_event_does_not_fail_the_wake() {
    let f = Fixture::new();
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            crate::common::IMAGE.into(),
        )
        .with_vm_programs(Arc::new(Failing(MemVmPrograms::new()))),
    );
    lifecycle.ensure_running(&shared(USER)).await.unwrap();
    lifecycle.sleep(&shared(USER)).await.unwrap();
    lifecycle.sleep(&shared(USER)).await.unwrap();
    let row = lifecycle.status(&shared(USER)).await.unwrap();
    f.driver
        .set_snapshot_unusable(&row.id, ColdBootReason::SnapshotRejected);
    let up = lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(up.state, VmState::Running);
}
