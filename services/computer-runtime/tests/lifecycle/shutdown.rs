//! The shutdown hibernate: every held VM is paused and hibernated through the lifecycle,
//! a bounded number at a time, within a deadline.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use computer_runtime::clock::{Clock, FakeClock};
use computer_runtime::driver::{DriverError, FakeDriver, Restored, VmDriver, VmSpec};
use computer_runtime::lifecycle::{Lifecycle, ShutdownReport, SHUTDOWN_HIBERNATE_CONCURRENCY};
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemStore;
use computer_runtime::store::{Pending, VmOp, VmRow, VmStore};

use crate::common::{isolated, shared, Fixture, IMAGE, T0, USER};

/// The deadline of runs that are not about the deadline.
const AMPLE: Duration = Duration::from_mins(2);
/// How long each driver call takes in the timing tests.
const STEP: Duration = Duration::from_secs(10);

/// Delegates to the fake driver, fails the hibernate of the VM named in `fail_hibernate`, and
/// records the most pause and hibernate calls in flight at once.
struct Probe {
    inner: FakeDriver,
    fail_hibernate: Mutex<Option<String>>,
    in_flight: AtomicUsize,
    peak: AtomicUsize,
}

impl Probe {
    async fn tracked(
        &self,
        call: impl std::future::Future<Output = Result<(), DriverError>>,
    ) -> Result<(), DriverError> {
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(now, Ordering::SeqCst);
        let out = call.await;
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        out
    }
}

#[async_trait]
impl VmDriver for Probe {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.start(vm).await
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.tracked(self.inner.pause(vm)).await
    }
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.resume(vm).await
    }
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let fails = self.fail_hibernate.lock().unwrap().as_deref() == Some(vm.id.as_str());
        if fails {
            return Err(DriverError::new("hibernate failed"));
        }
        self.tracked(self.inner.hibernate(vm)).await
    }
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore(vm).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.reset(vm).await
    }
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.stop(vm).await
    }
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.archive(vm).await
    }
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.destroy(vm).await
    }
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore_archived(vm).await
    }
    async fn has_vmm(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        self.inner.has_vmm(vm).await
    }
    async fn has_snapshot(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        self.inner.has_snapshot(vm).await
    }
}

struct Probed {
    store: Arc<MemStore>,
    driver: Arc<Probe>,
    lifecycle: Arc<Lifecycle>,
}

/// `vms` RUNNING VMs (isolated, one agent each) over the probe driver.
async fn running(vms: usize) -> Probed {
    let store = Arc::new(MemStore::new());
    let driver = Arc::new(Probe {
        inner: FakeDriver::new(),
        fail_hibernate: Mutex::new(None),
        in_flight: AtomicUsize::new(0),
        peak: AtomicUsize::new(0),
    });
    let clock = Arc::new(FakeClock::new(T0));
    let lifecycle = Arc::new(
        Lifecycle::new(store.clone(), driver.clone(), clock, IMAGE.into())
            .with_settings(store.clone()),
    );
    for _ in 0..vms {
        let agent = ulid::Ulid::generate().to_string();
        store.add_agent(USER, &agent);
        lifecycle
            .ensure_running(&isolated(USER, &agent))
            .await
            .unwrap();
    }
    Probed {
        store,
        driver,
        lifecycle,
    }
}

fn row(store: &MemStore, id: &str) -> VmRow {
    store.rows().into_iter().find(|r| r.id == id).unwrap()
}

fn reasons(store: &MemStore, id: &str) -> Vec<String> {
    let events = store.events().into_iter().filter(|e| e.vm_id == id);
    events.map(|e| e.reason).collect()
}

fn report(hibernated: usize, skipped: usize, failed: usize, not_reached: usize) -> ShutdownReport {
    ShutdownReport {
        hibernated,
        skipped,
        failed,
        not_reached,
    }
}

#[tokio::test]
async fn running_and_paused_vms_end_hibernated_through_pause_and_hibernate() {
    let f = Fixture::new();
    let paused = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    let agent = crate::common::AGENT;
    let up = f.lifecycle.ensure_running(&isolated(USER, agent)).await;
    let up = up.unwrap();
    let before = (
        reasons(&f.store, &paused.id).len(),
        reasons(&f.store, &up.id).len(),
    );

    let done = f.lifecycle.hibernate_held(AMPLE).await;

    assert_eq!(done, report(2, 0, 0, 0));
    for id in [&paused.id, &up.id] {
        let r = row(&f.store, id);
        assert_eq!((r.state, r.pending), (VmState::Hibernated, None));
    }
    assert_eq!(&reasons(&f.store, &paused.id)[before.0..], ["hibernate"]);
    assert_eq!(
        &reasons(&f.store, &up.id)[before.1..],
        ["pause", "hibernate"]
    );
}

#[tokio::test]
async fn a_running_row_without_a_vmm_is_not_touched() {
    let f = Fixture::new();
    let up = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.stop(&up.spec()).await.unwrap();
    let events = f.store.events().len();

    assert_eq!(f.lifecycle.hibernate_held(AMPLE).await, report(0, 0, 0, 0));
    assert_eq!(row(&f.store, &up.id), up);
    assert_eq!(f.store.events().len(), events);
    assert_eq!(
        (f.driver.count("pause"), f.driver.count("hibernate")),
        (0, 0)
    );
}

#[tokio::test]
async fn a_row_holding_a_live_claim_is_skipped() {
    let f = Fixture::new();
    let up = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let claim = Pending {
        op: VmOp::Pause,
        until: f.clock.now_secs() + 60,
    };
    let claimed = f.store.claim(&up, Some(claim)).await.unwrap().unwrap();

    assert_eq!(f.lifecycle.hibernate_held(AMPLE).await, report(0, 1, 0, 0));
    assert_eq!(row(&f.store, &up.id), claimed);
    assert_eq!(f.driver.count("pause"), 0);
}

#[tokio::test]
async fn one_failing_hibernate_leaves_the_others_hibernated() {
    let f = running(3).await;
    let rows = f.store.rows();
    *f.driver.fail_hibernate.lock().unwrap() = Some(rows[0].id.clone());

    assert_eq!(f.lifecycle.hibernate_held(AMPLE).await, report(2, 0, 1, 0));
    let failed = row(&f.store, &rows[0].id);
    assert_eq!((failed.state, failed.pending), (VmState::Paused, None));
    for r in &rows[1..] {
        assert_eq!(row(&f.store, &r.id).state, VmState::Hibernated);
    }
}

/// Six VMs, four at a time, two calls of `STEP` each: the first four are hibernated at 2 steps,
/// the last two are mid-pause at the deadline of 2.5 steps. Their pause claims are released, so
/// the next start's reconcile (no VMMs) fails them `vmm_lost`, keeping their system disk.
#[tokio::test(start_paused = true)]
async fn the_run_returns_at_its_deadline_and_reports_the_rest_not_reached() {
    let f = running(6).await;
    f.driver.inner.set_delay(STEP);
    let began = tokio::time::Instant::now();

    let done = f.lifecycle.hibernate_held(STEP * 5 / 2).await;

    assert_eq!(began.elapsed(), STEP * 5 / 2);
    assert_eq!(done, report(4, 0, 0, 2));
    let rows = f.store.rows();
    let hibernated = rows.iter().filter(|r| r.state == VmState::Hibernated);
    assert_eq!(hibernated.count(), 4);
    let cut: Vec<_> = rows
        .iter()
        .filter(|r| r.state == VmState::Running)
        .collect();
    assert_eq!(cut.len(), 2);
    assert!(cut.iter().all(|r| r.pending.is_none()), "{cut:?}");

    let restarted = Lifecycle::new(
        f.store.clone(),
        Arc::new(FakeDriver::new()),
        Arc::new(FakeClock::new(T0)),
        IMAGE.into(),
    );
    assert_eq!(restarted.reconcile_vmms().await, 2);
    for r in cut {
        let now = row(&f.store, &r.id);
        assert_eq!((now.state, now.pending), (VmState::Failed, None));
        assert!(!now.fresh_root_next);
        let last = reasons(&f.store, &r.id).pop();
        assert_eq!(last.as_deref(), Some("vmm_lost"));
    }
}

#[tokio::test(start_paused = true)]
async fn no_more_than_the_concurrency_limit_run_at_once() {
    let f = running(SHUTDOWN_HIBERNATE_CONCURRENCY + 2).await;
    f.driver.inner.set_delay(STEP);
    let began = tokio::time::Instant::now();

    let done = f.lifecycle.hibernate_held(AMPLE).await;

    assert_eq!(done, report(SHUTDOWN_HIBERNATE_CONCURRENCY + 2, 0, 0, 0));
    assert_eq!(
        f.driver.peak.load(Ordering::SeqCst),
        SHUTDOWN_HIBERNATE_CONCURRENCY
    );
    // Two waves of pause + hibernate.
    assert_eq!(began.elapsed(), STEP * 4);
}

#[tokio::test]
async fn a_zero_deadline_does_nothing() {
    let f = Fixture::new();
    let up = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();

    assert_eq!(
        f.lifecycle.hibernate_held(Duration::ZERO).await,
        report(0, 0, 0, 0)
    );
    assert_eq!(row(&f.store, &up.id), up);
    assert_eq!(f.driver.count("pause"), 0);
}

/// The shutdown pause skips its own sync, so the guest's filesystems are synced before it: the
/// pause does not start until the sync answers.
#[tokio::test(start_paused = true)]
async fn the_shutdown_syncs_the_guest_before_pausing_it() {
    let (f, desktops) = crate::wake_sleep::recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.set_sync_delay(crate::wake_sleep::SYNC_DELAY);
    let lifecycle = f.lifecycle.clone();
    let hibernating = tokio::spawn(async move { lifecycle.hibernate_held(AMPLE).await });

    tokio::time::sleep(crate::wake_sleep::SYNC_DELAY / 2).await;
    assert_eq!(crate::wake_sleep::syncs(&desktops), 1);
    assert_eq!(f.driver.count("pause"), 0, "paused while the sync ran");

    assert_eq!(hibernating.await.unwrap(), report(1, 0, 0, 0));
    assert_eq!(f.driver.count("pause"), 1);
    assert_eq!(crate::wake_sleep::syncs(&desktops), 1);
}

/// A sync that never answers delays the pause by 2 s at most: the VM still hibernates.
#[tokio::test(start_paused = true)]
async fn a_hung_sync_delays_the_shutdown_pause_by_two_seconds_at_most() {
    let (f, desktops) = crate::wake_sleep::recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.set_sync_delay(Duration::from_hours(1));
    let start = tokio::time::Instant::now();

    assert_eq!(f.lifecycle.hibernate_held(AMPLE).await, report(1, 0, 0, 0));

    assert_eq!(start.elapsed(), Duration::from_secs(2));
    assert_eq!(f.driver.count("pause"), 1);
}

/// A sync that fails is only logged: the VM still hibernates.
#[tokio::test]
async fn a_failed_sync_does_not_stop_the_shutdown_hibernate() {
    let (f, desktops) = crate::wake_sleep::recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.fail_on("sync_filesystems");

    assert_eq!(f.lifecycle.hibernate_held(AMPLE).await, report(1, 0, 0, 0));
}
