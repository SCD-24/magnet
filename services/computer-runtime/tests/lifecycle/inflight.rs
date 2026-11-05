//! Calls that meet an in-flight driver call: busy answers, expired claims and takeovers.

use std::time::Duration;

use crate::common::{self, isolated, shared, Fixture, AGENT, USER};
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::settings::Change;
use computer_runtime::store::VmStore;
use tonic::Code;

use crate::{assert_busy, ops};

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
        ..Change::default()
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
