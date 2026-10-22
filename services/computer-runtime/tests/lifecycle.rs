//! Lifecycle behaviour over in-memory fakes: ensure/sleep/reset, failures, concurrency.
mod common;

use std::time::Duration;

use common::{isolated, shared, Fixture, TimedFixture, AGENT, USER};
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::FakeDriver;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::memory::{MemStore, Write, WriteFault};
use computer_runtime::settings::Change;
use computer_runtime::store::{Pending, VmOp, VmRow, VmStore};
use tonic::Code;

/// Driver operations in completion order.
fn ops(f: &Fixture) -> Vec<&'static str> {
    driver_ops(&f.driver)
}

fn driver_ops(driver: &FakeDriver) -> Vec<&'static str> {
    driver.calls().into_iter().map(|c| c.op).collect()
}

/// The lease length of the fixtures (the default `VM_CLAIM_TIMEOUT_SECS`).
const LEASE: u64 = 300;

/// The shortest accepted lease (`MIN_VM_CLAIM_TIMEOUT_SECS`): a margin of 3 s, renewals every 4 s.
const SHORT_LEASE: i64 = computer_runtime::config::MIN_VM_CLAIM_TIMEOUT_SECS;

fn row_of(store: &MemStore) -> VmRow {
    store.rows().remove(0)
}

fn reasons_of(store: &MemStore) -> Vec<String> {
    store.events().into_iter().map(|e| e.reason).collect()
}

/// Asserts the VM holds a claim that is live now.
fn assert_claim_live(f: &TimedFixture, op: VmOp) {
    let row = row_of(&f.store);
    let p = row.pending.expect("claim held");
    assert_eq!(p.op, op);
    assert!(p.live(f.clock.now_secs()), "claim expired: {p:?}");
}

fn assert_busy(err: &tonic::Status) {
    assert_eq!((err.code(), err.message()), (Code::Unavailable, "vm_busy"));
}

fn states(f: &Fixture) -> Vec<(Option<VmState>, VmState, String)> {
    f.store
        .events()
        .into_iter()
        .map(|e| (e.from, e.to, e.reason))
        .collect()
}

#[tokio::test]
async fn ensure_running_creates_a_vm_and_starts_it() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert!(!row.shared_enabled);
    assert_eq!(f.driver.count("start"), 1);
    assert_eq!(
        states(&f),
        vec![
            (None, VmState::Starting, "create".into()),
            (Some(VmState::Starting), VmState::Running, "started".into()),
        ]
    );
}

#[tokio::test]
async fn ensure_running_is_idempotent_while_running() {
    let f = Fixture::new();
    let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let again = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(again.id, first.id);
    // Activity bumps the version so a racing stale-row writer loses its CAS.
    assert_eq!(again.version, first.version + 1);
    assert_eq!(f.driver.count("start"), 1);
    assert_eq!(f.store.events().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn concurrent_ensure_running_starts_one_vm() {
    let f = Fixture::new();
    f.driver.set_delay(Duration::from_secs(5));
    let calls: Vec<_> = (0..8)
        .map(|_| {
            let lc = f.lifecycle.clone();
            tokio::spawn(async move { lc.ensure_running(&shared(USER)).await })
        })
        .collect();
    let mut ids = std::collections::HashSet::new();
    for c in calls {
        ids.insert(c.await.unwrap().unwrap().id);
    }
    assert_eq!(ids.len(), 1);
    assert_eq!(f.store.rows().len(), 1);
    assert_eq!(f.driver.count("start"), 1);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn concurrent_wake_resumes_once() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let calls: Vec<_> = (0..6)
        .map(|_| {
            let lc = f.lifecycle.clone();
            tokio::spawn(async move { lc.ensure_running(&shared(USER)).await })
        })
        .collect();
    for c in calls {
        c.await.unwrap().unwrap();
    }
    assert_eq!(f.driver.count("resume"), 1);
    assert_eq!(f.store.rows()[0].state, VmState::Running);
}

#[tokio::test(start_paused = true)]
async fn sleep_racing_a_wake_is_busy_and_the_row_and_driver_agree() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;

    // The driver is still resuming: the row stays paused and a second sleep is refused.
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "vm_busy");

    assert_eq!(wake.await.unwrap().unwrap().state, VmState::Running);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.driver.count("hibernate"), 0);
    assert_eq!(f.driver.count("resume"), 1);
}

#[tokio::test]
async fn sleep_steps_running_to_paused_to_hibernated_then_refuses() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Paused
    );
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Hibernated
    );
    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(
        (f.driver.count("pause"), f.driver.count("hibernate")),
        (1, 1)
    );
}

#[tokio::test]
async fn ensure_running_wakes_paused_and_hibernated_vms() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert_eq!(
        f.lifecycle
            .ensure_running(&shared(USER))
            .await
            .unwrap()
            .state,
        VmState::Running
    );
    assert_eq!(f.driver.count("resume"), 1);
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert_eq!(
        f.lifecycle
            .ensure_running(&shared(USER))
            .await
            .unwrap()
            .state,
        VmState::Running
    );
    assert_eq!(f.driver.count("restore"), 1);
}

#[tokio::test]
async fn status_and_sleep_of_a_missing_vm_are_not_found() {
    let f = Fixture::new();
    assert_eq!(
        f.lifecycle.status(&shared(USER)).await.unwrap_err().code(),
        Code::NotFound
    );
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap_err().code(),
        Code::NotFound
    );
    assert_eq!(
        f.lifecycle.reset(&shared(USER)).await.unwrap_err().code(),
        Code::NotFound
    );
}

#[tokio::test]
async fn a_failed_start_marks_the_vm_failed_and_only_reset_recovers() {
    let f = Fixture::new();
    f.driver.fail_on("start");
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(f.store.rows()[0].state, VmState::Failed);

    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(f.driver.count("start"), 1);

    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.count("reset"), 1);
}

#[tokio::test]
async fn a_failed_wake_marks_the_vm_failed() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.fail_on("resume");
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(f.store.rows()[0].state, VmState::Failed);
}

#[tokio::test]
async fn a_failed_pause_leaves_the_state_unchanged_and_releases_its_claim() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.fail_on("pause");
    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.store.events().len(), 2);
    // Released, the VM is usable at once.
    f.driver.succeed_on("pause");
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Paused
    );
}

#[tokio::test]
async fn reset_rebuilds_from_any_state_and_keeps_the_vm() {
    let f = Fixture::new();
    let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(row.id, first.id);
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.count("reset"), 1);
    // Hibernated -> starting (reset) -> running (started).
    let tail: Vec<_> = states(&f).into_iter().rev().take(2).collect();
    assert_eq!(
        tail,
        vec![
            (Some(VmState::Starting), VmState::Running, "started".into()),
            (Some(VmState::Hibernated), VmState::Starting, "reset".into()),
        ]
    );
}

#[tokio::test]
async fn archived_vms_must_be_reset() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.lifecycle
        .advance(&row, computer_runtime::machine::Transition::Archive)
        .await
        .unwrap();
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(
        f.lifecycle.reset(&shared(USER)).await.unwrap().state,
        VmState::Running
    );
}

#[tokio::test]
async fn isolated_vms_need_an_owned_agent() {
    let f = Fixture::new();
    let row = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_eq!(row.agent_id.as_deref(), Some(AGENT));
    assert!(!row.shared_enabled);

    let other = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    let err = f
        .lifecycle
        .ensure_running(&isolated(USER, other))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    let err = f
        .lifecycle
        .ensure_running(&isolated("01ARZ3NDEKTSV4RRFFQ69G5FAY", AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(f.store.rows().len(), 1);
    assert_eq!(f.driver.count("start"), 1);
}

#[tokio::test]
async fn shared_and_isolated_vms_of_one_user_are_independent() {
    let f = Fixture::new();
    let s = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let i = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_ne!(s.id, i.id);
    f.lifecycle.sleep(&isolated(USER, AGENT)).await.unwrap();
    assert_eq!(
        f.lifecycle.status(&shared(USER)).await.unwrap().state,
        VmState::Running
    );
}

#[tokio::test]
async fn touch_records_activity_and_bumps_the_version_unless_claimed() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(10);
    f.store.touch(&row, common::T0 + 10).await.unwrap();
    let touched = f.store.rows().remove(0);
    assert_eq!(touched.version, row.version + 1);
    assert_eq!(touched.last_active_at, common::T0 + 10);

    // Under a claim (a driver call in flight) touch changes nothing.
    let claim = computer_runtime::store::Pending {
        op: VmOp::Pause,
        until: common::T0 + 1_000,
    };
    let claimed = f.store.claim(&touched, Some(claim)).await.unwrap().unwrap();
    f.store.touch(&claimed, common::T0 + 20).await.unwrap();
    assert_eq!(f.store.rows().remove(0), claimed);
}

/// Reset obeys a live claim: it does not displace an in-flight pause (which would land on the
/// machine after the reset and leave a paused machine under a RUNNING row).
#[tokio::test(start_paused = true)]
async fn a_reset_during_an_inflight_pause_is_busy_and_the_pause_settles() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;

    assert_busy(&f.lifecycle.reset(&shared(USER)).await.unwrap_err());
    assert_eq!(pause.await.unwrap().unwrap().state, VmState::Paused);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(ops(&f), ["start", "pause"]);
}

/// A reset may take over an expired claim; the late driver call it displaced is fenced: its
/// final write loses while the reset still holds the row, and the reset settles RUNNING.
#[tokio::test(start_paused = true)]
async fn a_reset_takes_over_an_expired_pause_and_the_late_pause_loses() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(301);
    f.driver.set_delay(Duration::from_secs(10));
    let lc = f.lifecycle.clone();
    let reset = tokio::spawn(async move { lc.reset(&shared(USER)).await });

    // The pause lands while the reset is still rebuilding: the reset owns the row.
    let err = pause.await.unwrap().unwrap_err();
    assert_eq!(err.code(), Code::Aborted);
    assert_eq!(reset.await.unwrap().unwrap().state, VmState::Running);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(ops(&f), ["start", "pause", "reset"]);
}

/// The /shared flag is not written under a live claim, so an in-flight pause still settles and
/// releases its claim; the desktop call is told to retry.
#[tokio::test(start_paused = true)]
async fn a_shared_flag_change_during_an_inflight_pause_is_busy_and_the_pause_settles() {
    let f = Fixture::new();
    let key = isolated(USER, AGENT);
    f.lifecycle.ensure_running(&key).await.unwrap();
    let row = f.lifecycle.status(&key).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let change = Change {
        isolated: true,
        shared_enabled: true,
        expected_version: 0,
    };
    f.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();

    assert_busy(&f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap_err());
    assert_eq!(pause.await.unwrap().unwrap().state, VmState::Paused);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert!(!row.shared_enabled);

    // The VM wakes normally (no 300 s vm_busy, no sweep failure) and picks up the flag.
    f.driver.set_delay(Duration::ZERO);
    let woke = f.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!((woke.state, woke.shared_enabled), (VmState::Running, true));
    f.clock.advance(301);
    f.lifecycle
        .idle_tick(&computer_runtime::config::IdleTimers::default())
        .await;
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
}

/// `open_stream` must not open a desktop stream on a VM being paused.
#[tokio::test(start_paused = true)]
async fn open_stream_during_an_inflight_pause_is_busy() {
    let f = Fixture::new();
    let key = shared(USER);
    f.lifecycle.ensure_running(&key).await.unwrap();
    let row = f.lifecycle.status(&key).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;

    assert_busy(&f.lifecycle.open_stream(&key, AGENT).await.unwrap_err());
    assert_eq!(pause.await.unwrap().unwrap().state, VmState::Paused);
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
}

/// Sleep never takes over another operation's expired claim: its holder is gone, so the VM is
/// failed as `ensure_running` would; the late resume only logs (the row is already FAILED).
#[tokio::test(start_paused = true)]
async fn sleep_fails_a_vm_whose_wake_claim_expired() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.clock.advance(301);

    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(f.store.rows()[0].state, VmState::Failed);
    assert_eq!(
        f.store.events().last().map(|e| e.reason.clone()),
        Some("timeout".into())
    );
    assert_eq!(f.driver.count("hibernate"), 0);

    assert_eq!(wake.await.unwrap().unwrap_err().code(), Code::Aborted);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert_eq!(ops(&f), ["start", "pause", "resume"]);
}

/// A STARTING row without a claim (from an instance older than claims) is someone's start in
/// flight until `claim_timeout` after it began; only then is it re-driven.
#[tokio::test]
async fn an_unclaimed_starting_vm_is_left_alone_until_the_claim_timeout() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    // As an older instance mid-start would have left it.
    f.store
        .transition(&row, VmState::Starting, "reset", common::T0, true, None)
        .await
        .unwrap()
        .unwrap();
    f.clock.advance(299);
    let same = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!((same.state, same.pending), (VmState::Starting, None));
    assert_eq!(f.driver.count("start"), 1);

    f.clock.advance(1);
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.driver.count("start"), 2);
}

/// `ensure_desktop` refuses a VM under an in-flight pause even when the /shared flag needs no
/// write, so no desktop is started on a machine being paused.
#[tokio::test(start_paused = true)]
async fn ensure_desktop_during_an_inflight_pause_is_busy() {
    let f = Fixture::new();
    let key = shared(USER);
    f.lifecycle.ensure_running(&key).await.unwrap();
    let row = f.lifecycle.status(&key).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_secs(1)).await;

    assert_busy(&f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap_err());
    assert_eq!(f.store.desktops().len(), 0);
    assert_eq!(pause.await.unwrap().unwrap().state, VmState::Paused);
}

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

/// A renewal that finds the row moved on (another writer bumped its version) ends the driver
/// call at once: the call is dropped at that renewal, never reaches the machine, and the newer
/// row is left as it is.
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

/// A renewal whose commit landed but whose reply was lost is adopted after a re-read: the
/// holder keeps its lease, renews on, and its call settles normally.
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

/// At the shortest lease a holder whose renewals keep failing drops its driver call at its
/// `held_until` less the 3 s margin (9 s in), before an observer whose clock runs 2 s ahead
/// (another replica) sees the claim expire (10 s in).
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

/// A renewal that commits as its holder stops (sent, landed, its reply never seen) leaves the
/// row one version on, carrying a claim this holder sent: the row is still the holder's, so it
/// is failed (`diverged`) and its claim released in one write, and the VM is not left busy.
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
    // The renewal at 4 s is lost: the holder keeps `held_until` at 12 s and stops at 9 s.
    f.store.fail_writes(Write::Claim, WriteFault::Lost, 1);
    tokio::time::sleep_until(began + Duration::from_secs(5)).await;
    assert_eq!(row_of(&f.store), claimed);
    // The renewal at 8 s lands but never answers; the stop at 9 s wins.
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

/// A call that succeeds while its renewal is in flight (the renewal landed but has not
/// answered) waits for that renewal's answer, so its final write settles the row the renewal
/// left: the VM is paused, its claim released, and it is not left busy.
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
    // The renewal at 4 s lands but never answers; the pause succeeds at 4.5 s.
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

/// A call that succeeds while a renewal is in flight, and whose stop comes before that
/// renewal answers, settles a row one version on that carries the renewal (sent, landed, its
/// reply never seen): the row is still the holder's, so it is settled (paused, claim
/// released), not failed as `diverged`, and the VM is not left busy.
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
    // The renewal at 4 s is lost: the holder keeps `held_until` at 12 s and stops at 9 s.
    f.store.fail_writes(Write::Claim, WriteFault::Lost, 1);
    tokio::time::sleep_until(began + Duration::from_secs(5)).await;
    assert_eq!(row_of(&f.store), claimed);
    // The renewal at 8 s lands but never answers; the pause succeeds at 8.5 s, the stop at
    // 9 s comes before that renewal times out.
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

/// A renewal that commits unseen as its call passes the deadline leaves the row one version
/// on, carrying a claim the holder sent: the row is still the holder's, so it is failed
/// (`driver_timeout`) and its claim released in one write, and the VM is not left busy.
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
    // The renewal at 32 s lands but never answers; the deadline at 36 s comes first.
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

/// A renewal that commits unseen as its pause fails on the driver leaves the row one version
/// on, carrying a claim the holder sent: the row is still the holder's, so its claim is
/// released (the state left unchanged, as for any failed pause), and the VM is not left busy.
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
    // The renewal at 4 s lands but never answers; the pause fails at 4.5 s.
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

/// A renewal that commits unseen as a wake fails on the driver leaves the row one version on,
/// carrying a claim the holder sent: the row is still the holder's, so it is failed (as for
/// any failed wake) and its claim released in one write, and the VM is not left busy.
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
    // The renewal at 4 s lands but never answers; the resume fails at 4.5 s.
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

/// The `Hung` write hook hangs each of its `times` writes, and lands each of them once.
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

/// A final write whose commit landed but whose reply was lost is the write the holder meant:
/// the call succeeds, and the VM is not failed as `diverged`.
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
