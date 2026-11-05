//! Archiving and retiring VMs against Postgres, under an archive claim.

use async_trait::async_trait;
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::{DriverError, FakeDriver, Restored, VmDriver, VmSpec};
use computer_runtime::machine::VmState;
use computer_runtime::store::{VmKey, VmRow};
use sqlx::postgres::PgPool;
use std::sync::{Arc, Mutex, OnceLock};

use crate::common::pg::{env, env_with, seed, sweeping_all_vms, vms_undisturbed, Env};
use crate::common::{scoped, shared};

use super::set_claim;

/// Most idle sweeps a test runs to reach its own VM: rows left by other runs can fill a batch
/// (`list_idle` takes the 100 oldest per stage), and each sweep moves them on.
const SWEEPS: usize = 50;

/// Sweeps until the VM of `key` has left `from`; returns its row.
async fn sweep_until_moved(e: &Env, key: &VmKey, from: VmState, timers: &IdleTimers) -> VmRow {
    for _ in 0..SWEEPS {
        e.lifecycle.idle_tick(timers).await;
        let row = e.lifecycle.status(key).await.unwrap();
        if row.state != from {
            return row;
        }
    }
    panic!("the vm was still {from} after {SWEEPS} sweeps");
}

/// The `pending_op` CHECK admits an archive claim and the store reads it back as `Archive`.
#[tokio::test]
async fn an_archive_claim_is_stored_and_read_back() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let key = shared(&user);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    let until = e.clock.now_secs() + 300;
    set_claim(&e.admin, &user, &vm.id, "hibernated", ("archive", until)).await;

    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let stored: (Option<String>,) =
        sqlx::query_as("SELECT pending_op FROM computer.vm WHERE id = $1::text")
            .bind(&vm.id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(stored.0.as_deref(), Some("archive"));
    let p = e.lifecycle.status(&key).await.unwrap().pending.unwrap();
    assert_eq!(p.op, computer_runtime::store::VmOp::Archive);

    // Released, so no live claim is left behind for later runs' sweeps.
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    sqlx::query(
        "UPDATE computer.vm SET pending_op = NULL, pending_until = NULL \
         WHERE id = $1::text AND user_id = $2::text",
    )
    .bind(&vm.id)
    .bind(&user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(e.lifecycle.status(&key).await.unwrap().pending, None);
}

/// Records the `pending_op` stored on the VM row while each `stop` and `archive` call runs
/// (keyed by VM id: an idle sweep also drives VMs left by other runs).
struct ClaimProbe {
    inner: Arc<FakeDriver>,
    pool: Arc<OnceLock<PgPool>>,
    seen: Mutex<Vec<(String, &'static str, Option<String>)>>,
}

impl ClaimProbe {
    async fn record(&self, op: &'static str, vm: &VmSpec) {
        let pool = self.pool.get().expect("probe pool set");
        let mut tx = scoped(pool, "computer_service", &vm.user_id).await;
        let (pending,): (Option<String>,) =
            sqlx::query_as("SELECT pending_op FROM computer.vm WHERE id = $1::text")
                .bind(&vm.id)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        tx.commit().await.unwrap();
        self.seen.lock().unwrap().push((vm.id.clone(), op, pending));
    }
}

#[async_trait]
impl VmDriver for ClaimProbe {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.start(vm).await
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.pause(vm).await
    }
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.resume(vm).await
    }
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.hibernate(vm).await
    }
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore(vm).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.reset(vm).await
    }
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.record("stop", vm).await;
        self.inner.stop(vm).await
    }
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.record("archive", vm).await;
        self.inner.archive(vm).await
    }
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.record("destroy", vm).await;
        self.inner.destroy(vm).await
    }
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore_archived(vm).await
    }
}

/// An `Env` whose lifecycle drives a [`ClaimProbe`] over the fake.
async fn probed_env() -> Option<(Env, Arc<ClaimProbe>)> {
    let pool = Arc::new(OnceLock::new());
    let mut probe = None;
    let e = env_with(|inner| {
        let p = Arc::new(ClaimProbe {
            inner,
            pool: pool.clone(),
            seen: Mutex::new(Vec::new()),
        });
        probe = Some(p.clone());
        p
    })
    .await?;
    pool.set(e.admin.clone()).unwrap();
    Some((e, probe.expect("probe built")))
}

fn claim_seen(probe: &ClaimProbe, vm_id: &str) -> Vec<(&'static str, Option<String>)> {
    probe
        .seen
        .lock()
        .unwrap()
        .iter()
        .filter(|(id, _, _)| id == vm_id)
        .map(|(_, op, pending)| (*op, pending.clone()))
        .collect()
}

#[tokio::test]
async fn a_hibernated_vm_is_archived_under_an_archive_claim() {
    let _guard = sweeping_all_vms().await;
    let Some((e, probe)) = probed_env().await else {
        return;
    };
    let (user, _) = seed(&e.admin).await;
    let timers = IdleTimers::default();
    let key = shared(&user);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();

    e.clock.advance(timers.archive_after);
    let row = sweep_until_moved(&e, &key, VmState::Hibernated, &timers).await;
    assert_eq!((row.state, row.pending), (VmState::Archived, None));
    assert_eq!(
        claim_seen(&probe, &vm.id),
        [("archive", Some("archive".into()))]
    );

    let woke = e.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!(
        (woke.id.as_str(), woke.state),
        (vm.id.as_str(), VmState::Running)
    );
    assert_eq!(e.driver.count("restore_archived"), 1);
}

#[tokio::test]
async fn a_failed_vm_is_retired_from_its_failure_time() {
    let _guard = sweeping_all_vms().await;
    let Some((e, probe)) = probed_env().await else {
        return;
    };
    let (user, _) = seed(&e.admin).await;
    let timers = IdleTimers {
        pause_after: 600,
        hibernate_after: 7_200,
        archive_after: 2_592_000,
    };
    let key = shared(&user);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.clock.advance(timers.archive_after - 10);
    e.driver.fail_on("restore");
    e.lifecycle.ensure_running(&key).await.unwrap_err();
    assert_eq!(
        e.lifecycle.status(&key).await.unwrap().state,
        VmState::Failed
    );

    e.clock.advance(30);
    e.lifecycle.idle_tick(&timers).await;
    assert_eq!(
        e.lifecycle.status(&key).await.unwrap().state,
        VmState::Failed
    );
    e.clock.advance(timers.archive_after - 30);
    let row = sweep_until_moved(&e, &key, VmState::Failed, &timers).await;
    assert_eq!((row.state, row.pending), (VmState::Archived, None));
    // Retiring stops the VMM, then archives, both under the one archive claim.
    let archive = Some("archive".to_string());
    assert_eq!(
        claim_seen(&probe, &vm.id),
        [("stop", archive.clone()), ("archive", archive)]
    );
}
