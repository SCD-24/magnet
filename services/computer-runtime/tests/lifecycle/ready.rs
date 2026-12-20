use std::time::Duration;

use crate::common::actions::{env, request, run, start_web, timed_env, Env};
use crate::common::{shared, TimedFixture, AGENT, USER};
use crate::{row_of, SHORT_LEASE};
use async_trait::async_trait;
use computer_runtime::clock::Clock;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS as LEASE;
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::desktop::SET_CLOCK_DEADLINE;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::programs::{ProgramStore, PROGRAM_START_TRACK_S};
use computer_runtime::store::{StoreError, VmRow};
use computer_runtime::vm_programs::{MemVmPrograms, VmProgram, VmProgramStore};
use serde_json::Value;
use std::sync::Arc;
use tonic::Code;

async fn asleep(sleeps: usize) -> Env<TimedFixture> {
    let e = timed_env(LEASE);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    for _ in 0..sleeps.min(2) {
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
    }
    if sleeps > 2 {
        let row = e.lifecycle.status(&shared(USER)).await.unwrap();
        e.lifecycle
            .advance(&row, Transition::Archive)
            .await
            .unwrap();
    }
    e
}

#[tokio::test(start_paused = true)]
async fn a_vm_is_running_only_after_its_daemon_answers() {
    let e = timed_env(LEASE);
    e.desktops.set_ready_delay(Duration::from_secs(10));
    let lc = e.lifecycle.clone();
    let start = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(e.f.driver.count("start"), 1);
    let row = row_of(&e.f.store);
    assert_eq!(row.state, VmState::Starting);
    assert!(row.pending.is_some());

    assert_eq!(start.await.unwrap().unwrap().state, VmState::Running);
    assert_eq!(row_of(&e.f.store).state, VmState::Running);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_never_answers_fails_the_vm_and_the_next_ensure_resets_it() {
    let e = timed_env(LEASE);
    e.desktops.fail_on("ready");
    let err = e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(row_of(&e.f.store).state, VmState::Failed);

    e.desktops.succeed_on("ready");
    let row = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test(start_paused = true)]
async fn a_wake_from_each_sleep_state_waits_for_the_daemon_and_fails_without_it() {
    for (sleeps, driver_op) in [(1, "resume"), (2, "restore"), (3, "restore_archived")] {
        let e = asleep(sleeps).await;
        e.desktops.set_ready_delay(Duration::from_secs(10));
        let lc = e.lifecycle.clone();
        let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert_eq!(e.f.driver.count(driver_op), 1, "{driver_op}");
        assert_ne!(row_of(&e.f.store).state, VmState::Running, "{driver_op}");
        assert_eq!(wake.await.unwrap().unwrap().state, VmState::Running);

        let e = asleep(sleeps).await;
        e.desktops.fail_on("ready");
        let err = e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
        assert_eq!(err.code(), Code::Unavailable, "{driver_op}");
        let row = row_of(&e.f.store);
        assert_eq!(
            (row.state, row.pending),
            (VmState::Failed, None),
            "{driver_op}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_cold_boot_forgets_the_program_rows_even_when_the_daemon_never_answers() {
    const STARTING: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    for misses_the_deadline in [true, false] {
        let e = timed_env(SHORT_LEASE);
        start_web(&e).await;
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
        let vm = row_of(&e.f.store);
        let now = e.f.clock.now_secs();
        let until = now + PROGRAM_START_TRACK_S;
        let store = &e.programs;
        store.record_owner(&vm, STARTING, now, until).await.unwrap();
        e.f.driver.set_renewal_due(&vm.id);
        if misses_the_deadline {
            e.desktops.set_ready_delay(Duration::from_secs(3_600));
        } else {
            e.desktops.fail_on("ready");
        }
        e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
        assert_eq!(e.f.driver.count("restore"), 1);
        let rows = e.programs.rows();
        let agents: Vec<&str> = rows.iter().map(|o| o.agent_id.as_str()).collect();
        assert_eq!(agents, [STARTING], "deadline missed: {misses_the_deadline}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_stalled_holder_forgets_no_row_of_the_holder_that_took_over() {
    let lease = LEASE.unsigned_abs();
    for (stall, ended) in [(10, "concurrent_update"), (lease, "lease_lost")] {
        let e = env();
        e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
        e.f.driver.set_renewal_due(&row_of(&e.f.store).id);
        e.desktops.set_ready_delay(Duration::from_secs(stall));
        let lc = e.lifecycle.clone();
        let stalled = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(e.f.driver.count("restore"), 1);

        e.desktops.set_ready_delay(Duration::ZERO);
        e.f.clock.advance(LEASE + 1);
        e.lifecycle.reset(&shared(USER)).await.unwrap();
        start_web(&e).await;
        assert_eq!(e.programs.rows()[0].starts_open, 0, "{ended}");

        let err = stalled.await.unwrap().unwrap_err();
        assert_eq!(err.message(), ended);
        assert_eq!(e.programs.rows().len(), 1, "{ended}");
        assert_eq!(e.desktops.running_programs(AGENT), ["web"], "{ended}");
    }
}

#[tokio::test(start_paused = true)]
async fn waiting_for_running_answers_vm_not_ready_while_the_daemon_is_pending() {
    let e = timed_env(12);
    e.desktops.set_ready_delay(Duration::from_secs(20));
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "vm_not_ready")
    );
    assert_ne!(row_of(&e.f.store).state, VmState::Running);
}

fn clock_sets<F>(e: &Env<F>) -> Vec<(String, usize)> {
    let calls = e.desktops.clock_calls().into_iter();
    calls.map(|c| (c.vm_id, c.readies)).collect()
}

fn sets_since<F>(e: &Env<F>, before: usize) -> Vec<(String, usize)> {
    clock_sets(e).split_off(before)
}

#[tokio::test(start_paused = true)]
async fn every_bring_up_sets_the_guest_clock_once_the_daemon_answers() {
    let e = timed_env(LEASE);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let vm = row_of(&e.f.store).id;
    assert_eq!(clock_sets(&e), [(vm.clone(), 1)], "start");
    e.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(e.f.driver.count("reset"), 1);
    assert_eq!(sets_since(&e, 1), [(vm, 2)], "reset");
    for (sleeps, driver_op) in [(1, "resume"), (2, "restore"), (3, "restore_archived")] {
        let e = asleep(sleeps).await;
        let before = clock_sets(&e);
        let (vm, readies) = before.last().cloned().unwrap();
        e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(e.f.driver.count(driver_op), 1, "{driver_op}");
        let after_its_ready = [(vm, readies + 1)];
        assert_eq!(sets_since(&e, before.len()), after_its_ready, "{driver_op}");

        let e = asleep(sleeps).await;
        let before = clock_sets(&e).len();
        e.desktops.fail_on("ready");
        e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
        assert_eq!(
            sets_since(&e, before),
            [],
            "{driver_op}: no set before the daemon answers"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_clock_that_cannot_be_set_does_not_fail_the_bring_up() {
    for failing in ["set_clock", "set_clock_unsupported"] {
        let e = asleep(2).await;
        e.desktops.fail_on(failing);
        let row = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(row.state, VmState::Running, "{failing}");
        assert_eq!(e.f.driver.count("restore"), 1, "{failing}");
    }
}

const DEADLINE_LEASES: u32 = 3;

#[tokio::test(start_paused = true)]
async fn a_slow_clock_set_does_not_push_a_wake_past_its_deadline() {
    let deadline = Duration::from_secs(LEASE.unsigned_abs()) * DEADLINE_LEASES;
    for (sleeps, driver_op) in [(1, "resume"), (2, "restore"), (3, "restore_archived")] {
        let e = asleep(sleeps).await;
        e.desktops
            .set_ready_delay(deadline.saturating_sub(Duration::from_secs(1)));
        e.desktops.set_clock_delay(SET_CLOCK_DEADLINE);
        let before = clock_sets(&e).len();
        let row = e.lifecycle.ensure_running(&shared(USER)).await;
        assert_eq!(row.unwrap().state, VmState::Running, "{driver_op}");
        assert_eq!(sets_since(&e, before).len(), 1, "{driver_op}");
    }
}

struct Hung(MemVmPrograms);

#[async_trait]
impl VmProgramStore for Hung {
    async fn record_program(&self, row: &VmProgram) -> Result<(), StoreError> {
        self.0.record_program(row).await
    }
    async fn forget_program(&self, vm: &VmRow, agent: &str, name: &str) -> Result<(), StoreError> {
        self.0.forget_program(vm, agent, name).await
    }
    async fn list_programs(&self, _vm: &VmRow) -> Result<Vec<VmProgram>, StoreError> {
        std::future::pending().await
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
    async fn append_restore_fell_back(&self, vm: &VmRow, p: &Value) -> Result<(), StoreError> {
        self.0.append_restore_fell_back(vm, p).await
    }
}

const EXIT_CHECK_BOUND: Duration = Duration::from_secs(10);

#[tokio::test(start_paused = true)]
async fn a_hung_exit_check_does_not_hold_up_a_running_reset() {
    let f = TimedFixture::with_claim_timeout(LEASE);
    let desktops = Arc::new(FakeDesktopDriver::new());
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            crate::common::IMAGE.into(),
        )
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone())
        .with_vm_programs(Arc::new(Hung(MemVmPrograms::new())))
        .with_claim_timeout(LEASE),
    );
    lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let began = tokio::time::Instant::now();

    let row = lifecycle.reset(&shared(USER)).await.unwrap();

    assert!(began.elapsed() <= EXIT_CHECK_BOUND, "{:?}", began.elapsed());
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.count("reset"), 1);
    let ops: Vec<_> = desktops.calls().iter().map(|c| c.op).collect();
    assert!(ops.contains(&"sync_filesystems"), "{ops:?}");
}
