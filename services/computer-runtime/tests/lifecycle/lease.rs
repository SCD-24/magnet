use std::time::Duration;

use crate::common::{shared, TimedFixture, USER};
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::memory::{Write, WriteFault};
use computer_runtime::store::{Pending, VmOp, VmStore};
use tonic::Code;

use crate::{assert_busy, assert_claim_live, driver_ops, reasons_of, row_of, LEASE};

#[tokio::test(start_paused = true)]
async fn poc1_a_pause_longer_than_the_lease_is_never_taken_over() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(2 * LEASE));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });

    for at in [LEASE + 1, LEASE + 150, 2 * LEASE - 10] {
        tokio::time::sleep_until(began + Duration::from_secs(at)).await;
        assert_claim_live(&f, VmOp::Pause);
        assert_eq!(f.lifecycle.idle_tick(&IdleTimers::default()).await, 0);
        assert_busy(&f.lifecycle.reset(&shared(USER)).await.unwrap_err());
        assert_eq!(row_of(&f.store).state, VmState::Running);
    }

    assert_eq!(pause.await.unwrap().unwrap().state, VmState::Paused);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(driver_ops(&f.driver), ["start", "pause"]);
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause"]);
}

#[tokio::test(start_paused = true)]
async fn poc2_a_wake_longer_than_the_lease_is_never_failed_or_reset_under_it() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(2 * LEASE));
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });

    tokio::time::sleep(Duration::from_secs(LEASE + 1)).await;
    assert_claim_live(&f, VmOp::Wake);
    assert_eq!(f.lifecycle.idle_tick(&IdleTimers::default()).await, 0);
    assert_eq!(row_of(&f.store).state, VmState::Paused);
    assert_busy(&f.lifecycle.reset(&shared(USER)).await.unwrap_err());

    assert_eq!(wake.await.unwrap().unwrap().state, VmState::Running);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(driver_ops(&f.driver), ["start", "pause", "resume"]);
    assert!(!reasons_of(&f.store).iter().any(|r| r == "timeout"));
}

#[tokio::test(start_paused = true)]
async fn poc3_ensure_running_never_answers_running_under_another_live_claim() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(2 * LEASE));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(LEASE + 50)).await;
    assert_busy(&f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err());
    assert_eq!(pause.await.unwrap().unwrap().state, VmState::Paused);

    f.driver.set_delay(Duration::ZERO);
    let running = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let wake = Pending {
        op: VmOp::Wake,
        until: f.clock.now_secs() + 300,
    };
    f.store.claim(&running, Some(wake)).await.unwrap().unwrap();
    assert_busy(&f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err());
    assert_eq!(driver_ops(&f.driver), ["start", "pause", "resume"]);
}

#[tokio::test(start_paused = true)]
async fn a_driver_call_twice_the_lease_renews_its_claim_and_settles() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(2 * LEASE));
    let lc = f.lifecycle.clone();
    let sleep = tokio::spawn(async move { lc.sleep(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let mut version = row_of(&f.store).version;
    for _ in 0..5 {
        tokio::time::sleep(Duration::from_secs(LEASE / 3 + 1)).await;
        assert_claim_live(&f, VmOp::Pause);
        let row = row_of(&f.store);
        assert!(row.version > version, "claim not renewed");
        version = row.version;
        assert_eq!(f.lifecycle.idle_tick(&IdleTimers::default()).await, 0);
    }
    assert_eq!(sleep.await.unwrap().unwrap().state, VmState::Paused);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause"]);
}

#[tokio::test(start_paused = true)]
async fn a_driver_call_hung_past_its_deadline_fails_the_vm_and_a_reset_recovers() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(1_000_000));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });

    tokio::time::sleep(Duration::from_secs(3 * LEASE - 10)).await;
    assert_claim_live(&f, VmOp::Pause);
    assert_eq!(f.lifecycle.idle_tick(&IdleTimers::default()).await, 0);

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_timeout")
    );
    assert_eq!(began.elapsed(), Duration::from_secs(3 * LEASE));
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(
        reasons_of(&f.store).last().map(String::as_str),
        Some("driver_timeout")
    );

    f.driver.set_delay(Duration::ZERO);
    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));
    assert_eq!(driver_ops(&f.driver), ["start", "reset"]);
}

#[tokio::test(start_paused = true)]
async fn a_driver_call_that_succeeds_after_its_lease_lapsed_fails_the_vm_as_diverged() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(LEASE.try_into().unwrap());
    f.driver.set_delay(Duration::ZERO);
    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!(err.code(), Code::Aborted);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(
        reasons_of(&f.store).last().map(String::as_str),
        Some("diverged")
    );
    assert_eq!(driver_ops(&f.driver), ["start", "reset", "pause"]);

    assert_eq!(
        f.lifecycle.reset(&shared(USER)).await.unwrap().state,
        VmState::Running
    );
}

#[tokio::test(start_paused = true)]
async fn a_holder_whose_renewals_fail_stops_before_its_lease_expires() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(LEASE + 100));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.store
        .fail_writes(Write::Claim, WriteFault::Lost, usize::MAX);
    f.store
        .fail_writes(Write::Transition, WriteFault::Lost, usize::MAX);

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Aborted, "lease_lost"));
    assert_eq!(began.elapsed(), Duration::from_secs(LEASE - LEASE / 6));
    assert_claim_live(&f, VmOp::Pause);

    tokio::time::sleep_until(began + Duration::from_secs(LEASE)).await;
    f.store.fail_writes(Write::Claim, WriteFault::Lost, 0);
    f.store.fail_writes(Write::Transition, WriteFault::Lost, 0);
    f.driver.set_delay(Duration::ZERO);
    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));

    tokio::time::sleep(Duration::from_secs(3 * LEASE)).await;
    assert_eq!(driver_ops(&f.driver), ["start", "reset"]);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
}
