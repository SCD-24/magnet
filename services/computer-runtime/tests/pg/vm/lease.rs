//! Driver calls longer than their lease against Postgres: renewal, abandonment and lapsed leases.

use std::time::Duration;

use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::{Transition, VmState};
use tonic::Code;

use crate::common::pg::{seed, sweeping_all_vms, timed_env, vms_undisturbed};
use crate::common::shared;

use super::{events, within};

/// A driver call longer than its lease renews the claim through the version CAS in Postgres:
/// mid-call the claim is live and its version has moved, the sweep leaves it, and the call
/// settles normally.
#[tokio::test]
async fn a_driver_call_longer_than_the_lease_renews_its_claim() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = timed_env(12).await else { return };
    let (user, _) = seed(&e.admin).await;
    let key = shared(&user);
    let ran = e.lifecycle.ensure_running(&key).await.unwrap();
    e.driver.set_delay(Duration::from_secs(13));
    let lc = e.lifecycle.clone();
    let sleep_key = key.clone();
    let sleep = tokio::spawn(async move { lc.sleep(&sleep_key).await });

    tokio::time::sleep(Duration::from_secs(9)).await;
    let mid = e.lifecycle.status(&key).await.unwrap();
    let p = mid.pending.expect("claim held");
    assert_eq!(p.op, computer_runtime::store::VmOp::Pause);
    assert!(p.live(e.clock.now_secs()), "claim expired: {p:?}");
    // The claim itself, then at least two renewals.
    assert!(
        mid.version >= ran.version + 3,
        "{} vs {}",
        mid.version,
        ran.version
    );
    // The pause in flight keeps the delay it read at its start; foreign idle VMs pause at once.
    e.driver.set_delay(Duration::ZERO);
    e.lifecycle.idle_tick(&IdleTimers::default()).await;
    let swept = e.lifecycle.status(&key).await.unwrap();
    assert_eq!(swept.state, VmState::Running);
    assert!(swept.pending.is_some());

    assert_eq!(within(sleep).await.unwrap().unwrap().state, VmState::Paused);
    let row = e.lifecycle.status(&key).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Paused, None));
    assert_eq!(
        events(&e.admin, &user, &ran.id).await,
        vec![
            (None, "starting".into(), "create".into()),
            (Some("running".into()), "paused".into(), "pause".into()),
            (Some("starting".into()), "running".into(), "started".into()),
        ]
    );
}

/// A hung driver call is abandoned at its deadline (three leases): the VM is failed with reason
/// `driver_timeout` and its claim released in one Postgres write; a reset then recovers it.
#[tokio::test]
async fn a_hung_driver_call_fails_the_vm_as_driver_timeout() {
    let _guard = vms_undisturbed().await;
    let Some(e) = timed_env(12).await else { return };
    let (user, _) = seed(&e.admin).await;
    let key = shared(&user);
    let ran = e.lifecycle.ensure_running(&key).await.unwrap();
    e.driver.set_delay(Duration::from_secs(60));
    let began = std::time::Instant::now();
    let err = e
        .lifecycle
        .advance(&ran, Transition::Pause)
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_timeout")
    );
    assert!(began.elapsed() < Duration::from_secs(45));
    let row = e.lifecycle.status(&key).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert!(events(&e.admin, &user, &ran.id).await.contains(&(
        Some("running".into()),
        "failed".into(),
        "driver_timeout".into()
    )));

    e.driver.set_delay(Duration::ZERO);
    let reset = e.lifecycle.reset(&key).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));
}

/// A driver call whose holder stopped renewing loses its lease to a reset; when it then
/// succeeds, its final write loses and the VM is failed as `diverged` in Postgres, with no
/// claim left behind.
#[tokio::test]
async fn a_driver_call_that_succeeds_after_its_lease_lapsed_fails_the_vm_as_diverged() {
    let _guard = vms_undisturbed().await;
    let Some(e) = timed_env(300).await else {
        return;
    };
    let (user, _) = seed(&e.admin).await;
    let key = shared(&user);
    let ran = e.lifecycle.ensure_running(&key).await.unwrap();
    e.driver.set_delay(Duration::from_secs(2));
    let lc = e.lifecycle.clone();
    let row = ran.clone();
    let pause = tokio::spawn(async move { lc.advance(&row, Transition::Pause).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    // The holder's renewals stop: the clock jumps past its lease before its first renewal.
    e.clock.advance(301);
    e.driver.set_delay(Duration::ZERO);
    let reset = e.lifecycle.reset(&key).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));

    assert_eq!(
        within(pause).await.unwrap().unwrap_err().code(),
        Code::Aborted
    );
    let row = e.lifecycle.status(&key).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Failed, None));
    assert!(events(&e.admin, &user, &ran.id).await.contains(&(
        Some("running".into()),
        "failed".into(),
        "diverged".into()
    )));
}
