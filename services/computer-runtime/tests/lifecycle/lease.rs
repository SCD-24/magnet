//! Driver calls longer than their lease: renewals, deadlines and lapsed leases.

use std::time::Duration;

use crate::common::{shared, TimedFixture, USER};
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::memory::{Write, WriteFault};
use computer_runtime::store::{Pending, VmOp, VmStore};
use tonic::Code;

use crate::{assert_busy, assert_claim_live, driver_ops, reasons_of, row_of, LEASE};

/// Reviewer proof 1 (was: a takeover of an expired pause, then a reconcile resume outliving its own claim,
/// left a FAILED row over a running machine). A pause running twice the lease keeps its claim
/// live: the sweep never fails it and a reset never takes it over, so nothing races it.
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

/// Reviewer proof 2 (was: a reconcile pause outliving its claim landed after a reset settled RUNNING,
/// leaving a paused machine under a RUNNING row). A wake running twice the lease keeps its
/// claim: the sweep leaves it, a reset is told to retry, and the wake settles RUNNING.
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

/// Reviewer proof 3 (was: `ensure_running` answered RUNNING while a reconcile resume held a RUNNING row
/// over a paused machine). While any other driver call holds the VM, `ensure_running` never
/// answers RUNNING: past the lease of a long pause it is busy, and a wake claim on a RUNNING
/// row (the shape the reconcile left) is busy too.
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

/// A sleep running twice the lease renews its claim (each renewal is a CAS that bumps the
/// version), so the sweep finds nothing to do, and the call settles normally.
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

/// A driver call that hangs is abandoned at its deadline (three leases): the VM is failed
/// (`driver_timeout`) and its claim released in one write, and a reset then rebuilds it.
#[tokio::test(start_paused = true)]
async fn a_driver_call_hung_past_its_deadline_fails_the_vm_and_a_reset_recovers() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(1_000_000));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });

    // Up to the deadline the hung call still holds a live, renewed claim.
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
    // The abandoned pause was dropped before it reached the (fake) machine.
    assert_eq!(driver_ops(&f.driver), ["start", "reset"]);
}

/// A holder that stops renewing (hung) loses its lease; a reset takes over and settles RUNNING.
/// When the hung pause then succeeds, its final write loses: the machine may be paused under a
/// RUNNING row, so the VM is failed as `diverged` (no driver call is made to repair it), and no
/// claim is left behind. A reset recovers it.
#[tokio::test(start_paused = true)]
async fn a_driver_call_that_succeeds_after_its_lease_lapsed_fails_the_vm_as_diverged() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    // The holder's renewals stop (the clock jumps past its lease before its first renewal).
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

/// A holder whose renewals keep failing (the database is down) stops its driver call at its
/// own `held_until` less the margin (a sixth of the lease), before its claim expires; the call
/// is dropped there. A reset after the expiry then takes the VM over, and no driver operation
/// of the old holder lands after it.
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
    // The outage kept the stop from being recorded: the claim is still there, not yet expired.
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
