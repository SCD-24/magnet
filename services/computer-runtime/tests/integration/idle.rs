use super::common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use common::{isolated, shared, Fixture, AGENT, IMAGE, T0, USER};
use computer_runtime::clock::FakeClock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::{DriverError, FakeDriver, Restored, VmDriver, VmSpec};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::memory::MemStore;
use computer_runtime::store::VmStore;
use tonic::Code;

const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

fn reasons(f: &Fixture) -> Vec<String> {
    f.store.events().into_iter().map(|e| e.reason).collect()
}

fn ops(f: &Fixture) -> Vec<&'static str> {
    f.driver.calls().into_iter().map(|c| c.op).collect()
}

fn assert_timed_out(f: &Fixture) {
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(reasons(f).last().map(String::as_str), Some("timeout"));
}

#[tokio::test]
async fn running_vm_pauses_after_ten_minutes_idle_and_hibernates_after_two_hours() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let base = f.store.events().len();

    f.clock.advance(599);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(f.store.rows()[0].state, VmState::Running);

    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    assert_eq!(f.store.events().len(), base + 1);
    assert_eq!(f.driver.count("pause"), 1);

    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);

    f.clock.advance(7_200 - 600);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
    assert_eq!(f.store.events().len(), base + 2);
    assert_eq!(f.driver.count("hibernate"), 1);
    assert_eq!(&reasons(&f)[base..], ["pause", "hibernate"]);
}

#[tokio::test]
async fn each_vm_moves_at_most_one_step_per_scan() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(3 * 7_200);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
}

#[tokio::test]
async fn hibernated_vm_is_archived_after_thirty_days() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.clock.advance(2_592_000 - 1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Archived);
    assert_eq!(f.store.rows()[0].pending, None);
    assert_eq!(reasons(&f).last().map(String::as_str), Some("archive"));
    assert_eq!(f.driver.count("archive"), 1);
}

#[tokio::test]
async fn a_failing_archive_leaves_the_vm_hibernated_without_a_claim() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    let events = f.store.events().len();
    f.clock.advance(TIMERS.archive_after);
    f.driver.fail_on("archive");
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Hibernated, None));
    assert_eq!(f.store.events().len(), events);
    f.driver.succeed_on("archive");
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Archived);
}

#[tokio::test]
async fn a_failed_vm_is_retired_after_the_archive_timer_from_its_failure() {
    let f = Fixture::new();
    f.driver.fail_on("start");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(f.store.rows()[0].state, VmState::Failed);
    f.clock.advance(2_592_000 - 1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Archived);
    assert_eq!(f.store.rows()[0].pending, None);
    assert_eq!(reasons(&f).last().map(String::as_str), Some("retire"));
    assert_eq!(ops(&f), ["start", "stop", "archive"]);
}

#[tokio::test]
async fn ensure_running_resumes_from_each_idle_step_and_restarts_the_timer() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(600);
    f.lifecycle.idle_tick(&TIMERS).await;
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.store.rows()[0].state, VmState::Running);
    assert_eq!(f.driver.count("resume"), 1);

    f.clock.advance(599);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);

    f.clock.advance(1 + 7_200);
    f.lifecycle.idle_tick(&TIMERS).await;
    f.lifecycle.idle_tick(&TIMERS).await;
    assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(f.store.rows()[0].state, VmState::Running);
    assert_eq!(f.driver.count("restore"), 1);
}

#[tokio::test]
async fn ensure_running_on_a_running_vm_counts_as_activity() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(500);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(500);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    f.clock.advance(100);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
}

#[tokio::test]
async fn a_failing_pause_is_skipped_and_retried_on_the_next_scan() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(600);
    f.driver.fail_on("pause");
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(f.store.rows()[0].state, VmState::Running);
    f.driver.succeed_on("pause");
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
}

#[tokio::test]
async fn a_long_hibernated_vm_that_fails_to_wake_is_retired_from_its_failure_not_its_activity() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.clock.advance(TIMERS.archive_after - 10);
    f.driver.fail_on("restore");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(f.store.rows()[0].state, VmState::Failed);

    f.clock.advance(30);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(f.store.rows()[0].state, VmState::Failed);
    f.clock.advance(TIMERS.archive_after - 30);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(f.store.rows()[0].state, VmState::Archived);
}

#[tokio::test(start_paused = true)]
async fn the_sweep_fails_a_lapsed_start_and_the_late_start_only_logs() {
    let f = Fixture::new();
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let start = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(301);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_timed_out(&f);

    assert_eq!(start.await.unwrap().unwrap_err().code(), Code::Aborted);
    assert_timed_out(&f);
    assert_eq!(ops(&f), ["start"]);
}

#[tokio::test(start_paused = true)]
async fn the_sweep_fails_an_expired_pause_and_the_late_pause_stays() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(301);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_timed_out(&f);

    assert_eq!(pause.await.unwrap().unwrap_err().code(), Code::Aborted);
    assert_timed_out(&f);
    assert_eq!(ops(&f), ["start", "pause"]);
}

#[tokio::test(start_paused = true)]
async fn the_sweep_fails_an_expired_wake_and_the_late_resume_only_logs() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(301);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_timed_out(&f);

    assert_eq!(wake.await.unwrap().unwrap_err().code(), Code::Aborted);
    assert_timed_out(&f);
    assert_eq!(ops(&f), ["start", "pause", "resume"]);
}

#[tokio::test(start_paused = true)]
async fn the_sweep_fails_an_expired_hibernate_and_the_late_hibernate_stays() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let hibernate = tokio::spawn(async move { lc.sleep(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(301);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_timed_out(&f);

    assert_eq!(hibernate.await.unwrap().unwrap_err().code(), Code::Aborted);
    assert_timed_out(&f);
    assert_eq!(ops(&f), ["start", "pause", "hibernate"]);
}

#[tokio::test]
async fn the_sweep_leaves_an_unclaimed_starting_vm_alone_until_the_claim_timeout() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.store
        .transition(&row, VmState::Starting, "reset", T0, true, None)
        .await
        .unwrap()
        .unwrap();
    f.clock.advance(299);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 0);
    assert_eq!(f.store.rows()[0].state, VmState::Starting);
    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&TIMERS).await, 1);
    assert_timed_out(&f);
}

struct HangingDriver {
    inner: Arc<FakeDriver>,
    hang: Mutex<Option<String>>,
}

#[async_trait]
impl VmDriver for HangingDriver {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.start(vm).await
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let hangs = self.hang.lock().unwrap().as_deref() == Some(vm.id.as_str());
        if hangs {
            std::future::pending::<()>().await;
        }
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
}

#[tokio::test(start_paused = true)]
async fn a_hung_driver_call_does_not_stop_the_idle_scan() {
    let store = Arc::new(MemStore::new());
    store.add_agent(USER, AGENT);
    let inner = Arc::new(FakeDriver::new());
    let driver = Arc::new(HangingDriver {
        inner: inner.clone(),
        hang: Mutex::new(None),
    });
    let clock = Arc::new(FakeClock::new(T0));
    let lifecycle = Lifecycle::new(store.clone(), driver.clone(), clock.clone(), IMAGE.into())
        .with_settings(store.clone());
    let hung = lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let other = lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    store.set_last_active(&hung.id, T0 - 1);
    *driver.hang.lock().unwrap() = Some(hung.id.clone());
    clock.advance(TIMERS.pause_after);

    let began = tokio::time::Instant::now();
    assert_eq!(lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(began.elapsed(), Duration::from_mins(15));
    let row = |id: &str| store.rows().into_iter().find(|r| r.id == id).unwrap();
    assert_eq!(
        (row(&hung.id).state, row(&hung.id).pending),
        (VmState::Failed, None)
    );
    assert_eq!(
        (row(&other.id).state, row(&other.id).pending),
        (VmState::Paused, None)
    );
    let hung_reasons: Vec<String> = store
        .events()
        .into_iter()
        .filter(|e| e.vm_id == hung.id)
        .map(|e| e.reason)
        .collect();
    assert_eq!(
        hung_reasons.last().map(String::as_str),
        Some("driver_timeout")
    );
    assert_eq!(inner.count("pause"), 1);

    clock.advance(TIMERS.hibernate_after);
    assert_eq!(lifecycle.idle_tick(&TIMERS).await, 1);
    assert_eq!(row(&other.id).state, VmState::Hibernated);
}

#[tokio::test(start_paused = true)]
async fn idle_stages_advance_multiple_vms_concurrently_up_to_the_cap() {
    let f = Fixture::new();
    let step = Duration::from_secs(10);
    let total = computer_runtime::idle::IDLE_STEP_CONCURRENCY + 2;
    for _ in 0..total {
        let agent = ulid::Ulid::generate().to_string();
        f.store.add_agent(USER, &agent);
        f.lifecycle
            .ensure_running(&isolated(USER, &agent))
            .await
            .unwrap();
    }
    f.driver.set_delay(step);
    f.clock.advance(TIMERS.pause_after);

    let began = tokio::time::Instant::now();
    assert_eq!(f.lifecycle.idle_stages_tick(&TIMERS).await, total);
    assert_eq!(began.elapsed(), step * 2);
}
