use std::time::Duration;

use crate::common::{self, shared, Fixture, TimedFixture, USER};
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::memory::{Write, WriteFault};
use computer_runtime::store::{VmOp, VmStore};
use tonic::Code;

use crate::{driver_ops, reasons_of, row_of, LEASE, SHORT_LEASE};

#[tokio::test(start_paused = true)]
async fn a_renewal_that_loses_its_cas_stops_the_driver_call_at_once() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(LEASE));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    let other = f
        .store
        .claim(&claimed, claimed.pending)
        .await
        .unwrap()
        .unwrap();

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Aborted, "lease_lost"));
    assert_eq!(began.elapsed(), Duration::from_secs(LEASE / 3));
    tokio::time::sleep(Duration::from_secs(2 * LEASE)).await;
    assert_eq!(driver_ops(&f.driver), ["start"]);
    assert_eq!(row_of(&f.store), other);
}

#[tokio::test(start_paused = true)]
async fn a_renewal_whose_reply_was_lost_is_adopted_and_the_call_settles() {
    let f = TimedFixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(2 * LEASE));
    let lc = f.lifecycle.clone();
    let sleep = tokio::spawn(async move { lc.sleep(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.store.fail_writes(Write::Claim, WriteFault::Committed, 1);

    assert_eq!(sleep.await.unwrap().unwrap().state, VmState::Paused);
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(driver_ops(&f.driver), ["start", "pause"]);
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause"]);
}

#[tokio::test(start_paused = true)]
async fn a_holder_stops_before_an_observer_two_seconds_ahead_sees_its_claim_expire() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    let observer = common::TokioClock::new(f.clock.now_secs());
    observer.advance(2);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(100));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move {
        let done = lc.advance(&row, Transition::Pause).await;
        (done, tokio::time::Instant::now())
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    f.store
        .fail_writes(Write::Claim, WriteFault::Lost, usize::MAX);
    f.store
        .fail_writes(Write::Transition, WriteFault::Lost, usize::MAX);
    let until = row_of(&f.store).pending.expect("claim held").until;
    assert_eq!(until, f.clock.now_secs() + SHORT_LEASE);

    let expired_seen = loop {
        if until <= observer.now_secs() {
            break tokio::time::Instant::now();
        }
        assert_eq!(f.lifecycle.idle_tick(&IdleTimers::default()).await, 0);
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert!(
        pause.is_finished(),
        "driver call still running when the claim looked expired"
    );
    let (done, stopped) = pause.await.unwrap();
    let err = done.unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Aborted, "lease_lost"));
    assert_eq!(stopped - began, Duration::from_secs(9));
    assert_eq!(expired_seen - began, Duration::from_secs(10));
    assert_eq!(driver_ops(&f.driver), ["start"]);
}

#[tokio::test(start_paused = true)]
async fn a_renewal_that_commits_as_its_holder_stops_is_failed_and_released() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(100));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    f.store.fail_writes(Write::Claim, WriteFault::Lost, 1);
    tokio::time::sleep_until(began + Duration::from_secs(5)).await;
    assert_eq!(row_of(&f.store), claimed);
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Aborted, "lease_lost"));
    assert_eq!(began.elapsed(), Duration::from_secs(9));
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(row.version, claimed.version + 2);
    assert_eq!(reasons_of(&f.store), ["create", "started", "diverged"]);
    assert_eq!(driver_ops(&f.driver), ["start"]);

    f.driver.set_delay(Duration::ZERO);
    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn a_call_that_succeeds_while_its_renewal_is_in_flight_settles_on_the_renewed_row() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_millis(4_500));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let paused = pause.await.unwrap().unwrap();
    assert_eq!((paused.state, paused.pending), (VmState::Paused, None));
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(row.version, claimed.version + 2);
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause"]);
    assert_eq!(driver_ops(&f.driver), ["start", "pause"]);

    f.driver.set_delay(Duration::ZERO);
    let woke = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!((woke.state, woke.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn a_renewal_that_commits_unseen_as_its_call_succeeds_is_settled() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_millis(8_500));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    f.store.fail_writes(Write::Claim, WriteFault::Lost, 1);
    tokio::time::sleep_until(began + Duration::from_secs(5)).await;
    assert_eq!(row_of(&f.store), claimed);
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let paused = pause.await.unwrap().unwrap();
    assert_eq!(began.elapsed(), Duration::from_secs(9));
    assert_eq!((paused.state, paused.pending), (VmState::Paused, None));
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(row.version, claimed.version + 2);
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause"]);

    f.driver.set_delay(Duration::ZERO);
    let woke = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!((woke.state, woke.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn a_renewal_that_commits_unseen_at_the_deadline_is_failed_and_released() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(1_000_000));
    let began = tokio::time::Instant::now();
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep_until(began + Duration::from_secs(30)).await;
    let renewed = row_of(&f.store);
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_timeout")
    );
    assert_eq!(began.elapsed(), Duration::from_secs(36));
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(row.version, renewed.version + 2);
    assert_eq!(
        reasons_of(&f.store),
        ["create", "started", "driver_timeout"]
    );

    f.driver.set_delay(Duration::ZERO);
    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn a_renewal_that_commits_unseen_as_a_pause_fails_is_released() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_millis(4_500));
    f.driver.fail_on("pause");
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let err = pause.await.unwrap().unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_failed")
    );
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(row.version, claimed.version + 2);
    assert_eq!(reasons_of(&f.store), ["create", "started"]);

    f.driver.set_delay(Duration::ZERO);
    f.driver.succeed_on("pause");
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Paused
    );
}

#[tokio::test(start_paused = true)]
async fn a_renewal_that_commits_unseen_as_a_wake_fails_is_failed_and_released() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_millis(4_500));
    f.driver.fail_on("resume");
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    assert_eq!(claimed.pending.map(|p| p.op), Some(VmOp::Wake));
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let err = wake.await.unwrap().unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_failed")
    );
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(row.version, claimed.version + 2);
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause", "fail"]);

    f.driver.set_delay(Duration::ZERO);
    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn a_hung_write_hook_hangs_each_of_its_writes_and_lands_each_once() {
    let f = Fixture::new();
    let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 2);
    let wait = Duration::from_secs(1);
    for n in 1..=2 {
        let row = row_of(&f.store);
        let hung = tokio::time::timeout(wait, f.store.claim(&row, None)).await;
        assert!(hung.is_err(), "write {n} answered");
        assert_eq!(row_of(&f.store).version, first.version + n);
    }
    let row = row_of(&f.store);
    let landed = f.store.claim(&row, None).await.unwrap().unwrap();
    assert_eq!(landed.version, first.version + 3);
}

#[tokio::test]
async fn a_final_write_whose_reply_was_lost_counts_as_written() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.store
        .fail_writes(Write::Transition, WriteFault::Committed, 1);

    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Paused
    );
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(reasons_of(&f.store), ["create", "started", "pause"]);
}
