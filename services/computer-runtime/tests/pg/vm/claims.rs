//! VM claims against Postgres: idle steps and resets under live claims, stuck starts and the sweep.

use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::{RestorePath, Transition, VmState};
use computer_runtime::settings::Change;
use sqlx::postgres::PgPool;
use std::sync::Arc;
use tonic::Code;

use crate::common::pg::{env, env_with, seed, sweeping_all_vms, ulid, vms_undisturbed};
use crate::common::{isolated, scoped, shared, IMAGE};

use super::{entered, events, set_claim, within, Gate, GatedDriver};

/// Inserts a shared VM row as `computer_service` (the production role) in `state`, holding
/// `claim` (`(op, until)`); stands in for a driver call whose caller is gone. Returns its id.
async fn seed_vm(pool: &PgPool, user: &str, state: &str, claim: Option<(&str, i64)>) -> String {
    let id = ulid();
    let mut tx = scoped(pool, "computer_service", user).await;
    sqlx::query(
        "INSERT INTO computer.vm (id, user_id, kind, state, image_version, pending_op, \
         pending_until) VALUES ($1::text, $2::text, 'shared', $3, $4, $5, to_timestamp($6::bigint))",
    )
    .bind(&id)
    .bind(user)
    .bind(state)
    .bind(IMAGE)
    .bind(claim.map(|c| c.0))
    .bind(claim.map(|c| c.1))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

#[tokio::test]
async fn an_idle_pause_never_lands_under_a_caller_told_the_vm_is_running() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let key = shared(&user);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();

    // The idle loop read the row, then a caller was told "running": activity bumps the version,
    // so the pause loses its claim and never reaches the driver.
    let stale = e.lifecycle.status(&key).await.unwrap();
    e.lifecycle.ensure_running(&key).await.unwrap();
    let err = e
        .lifecycle
        .advance(&stale, Transition::Pause)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Aborted);
    assert_eq!(e.driver.count("pause"), 0);
    assert_eq!(
        e.lifecycle.status(&key).await.unwrap().state,
        VmState::Running
    );

    // A pause already in flight: callers are told to retry, never "running".
    let until = e.clock.now_secs() + 300;
    set_claim(&e.admin, &user, &vm.id, "running", ("pause", until)).await;
    for err in [
        e.lifecycle.ensure_running(&key).await.unwrap_err(),
        e.lifecycle.sleep(&key).await.unwrap_err(),
    ] {
        assert_eq!(err.code(), Code::Unavailable);
        assert_eq!(err.message(), "vm_busy");
    }

    // A wake in flight: the row keeps reporting paused (so GetStatus keeps a resume ETA) and
    // no second driver call is made.
    set_claim(&e.admin, &user, &vm.id, "paused", ("wake", until)).await;
    let waking = e.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!(waking.state, VmState::Paused);
    assert_eq!(RestorePath::of(Some(waking.state)), RestorePath::Resume);
    assert_eq!((e.driver.count("pause"), e.driver.count("resume")), (0, 0));
}

#[tokio::test]
async fn a_reset_during_a_start_is_busy_and_the_start_settles() {
    let _guard = vms_undisturbed().await;
    let (start_gate, reset_gate) = (Gate::new(), Gate::new());
    let (sg, rg) = (start_gate.clone(), reset_gate.clone());
    let Some(e) = env_with(move |inner| {
        Arc::new(GatedDriver {
            inner,
            start: sg,
            reset: rg,
        })
    })
    .await
    else {
        return;
    };
    let (user, _) = seed(&e.admin).await;
    let key = shared(&user);

    let lc = e.lifecycle.clone();
    let start_key = key.clone();
    let start = tokio::spawn(async move { lc.ensure_running(&start_key).await });
    entered(&start_gate).await;

    // The start's claim is live: a reset must not displace it (a live claim excludes other
    // drivers), so it is told to retry and never reaches the driver.
    let err = e.lifecycle.reset(&key).await.unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Unavailable, "vm_busy"));
    assert_eq!(reset_gate.entered.available_permits(), 0);

    start_gate.release.add_permits(1);
    assert_eq!(
        within(start).await.unwrap().unwrap().state,
        VmState::Running
    );
    let row = e.lifecycle.status(&key).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!((e.driver.count("start"), e.driver.count("reset")), (1, 0));
}

#[tokio::test]
async fn stuck_starts_are_re_driven_by_ensure_running_and_failed_by_the_idle_sweep() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let timers = IdleTimers::default();
    let (redriven, stuck) = (seed(&e.admin).await.0, seed(&e.admin).await.0);
    let expired = e.clock.now_secs() - 1;
    let a = seed_vm(&e.admin, &redriven, "starting", Some(("start", expired))).await;
    let b = seed_vm(&e.admin, &stuck, "starting", Some(("start", expired))).await;

    let row = e
        .lifecycle
        .ensure_running(&shared(&redriven))
        .await
        .unwrap();
    assert_eq!((row.id.as_str(), row.state), (a.as_str(), VmState::Running));
    assert_eq!(row.pending, None);
    assert_eq!(e.driver.count("start"), 1);
    assert_eq!(
        events(&e.admin, &redriven, &a).await,
        vec![(Some("starting".into()), "running".into(), "started".into())]
    );

    assert!(e.lifecycle.idle_tick(&timers).await >= 1);
    assert_eq!(
        e.lifecycle.status(&shared(&stuck)).await.unwrap().state,
        VmState::Failed
    );
    assert_eq!(
        events(&e.admin, &stuck, &b).await,
        vec![(Some("starting".into()), "failed".into(), "timeout".into())]
    );
    assert_eq!(e.driver.count("start"), 1);
    assert_eq!(
        e.lifecycle.status(&shared(&redriven)).await.unwrap().state,
        VmState::Running
    );
}

/// Sets a VM's `last_active_at` directly.
async fn set_last_active(pool: &PgPool, user: &str, id: &str, at: i64) {
    let mut tx = scoped(pool, "computer_service", user).await;
    sqlx::query(
        "UPDATE computer.vm SET last_active_at = to_timestamp($3::bigint) \
         WHERE id = $1::text AND user_id = $2::text",
    )
    .bind(id)
    .bind(user)
    .bind(at)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn the_sweep_fails_expired_pause_wake_and_hibernate_claims() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let timers = IdleTimers::default();
    let expired = e.clock.now_secs() - 1;
    let live = e.clock.now_secs() + 300;
    let mut vms = Vec::new();
    for (state, op) in [
        ("running", "pause"),
        ("paused", "wake"),
        ("paused", "hibernate"),
    ] {
        let user = seed(&e.admin).await.0;
        let id = seed_vm(&e.admin, &user, state, Some((op, expired))).await;
        vms.push((user, id, state));
    }
    let held = seed(&e.admin).await.0;
    let held_id = seed_vm(&e.admin, &held, "running", Some(("pause", live))).await;

    assert!(e.lifecycle.idle_tick(&timers).await >= 3);
    for (user, id, from) in &vms {
        let row = e.lifecycle.status(&shared(user)).await.unwrap();
        assert_eq!((row.state, row.pending), (VmState::Failed, None));
        assert_eq!(
            events(&e.admin, user, id).await,
            vec![(Some((*from).into()), "failed".into(), "timeout".into())]
        );
    }
    let row = e.lifecycle.status(&shared(&held)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert!(row.pending.is_some());
    // Only this test's VMs: the sweep may also pause VMs left idle by other runs.
    let ours: Vec<&str> = vms
        .iter()
        .map(|(_, id, _)| id.as_str())
        .chain([held_id.as_str()])
        .collect();
    let calls = e
        .driver
        .calls()
        .into_iter()
        .filter(|c| ours.contains(&c.vm_id.as_str()));
    assert_eq!(calls.count(), 0);
}

/// A starting row without a claim comes from an instance older than claims (a rolling deploy):
/// it is stale only once it has been starting for the claim timeout.
#[tokio::test]
async fn an_unclaimed_starting_vm_is_stale_only_after_the_claim_timeout() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let timers = IdleTimers::default();
    let now = e.clock.now_secs();
    let (young, old) = (seed(&e.admin).await.0, seed(&e.admin).await.0);
    let y = seed_vm(&e.admin, &young, "starting", None).await;
    set_last_active(&e.admin, &young, &y, now - 299).await;
    let o = seed_vm(&e.admin, &old, "starting", None).await;
    set_last_active(&e.admin, &old, &o, now - 300).await;

    e.lifecycle.idle_tick(&timers).await;
    assert_eq!(
        e.lifecycle.status(&shared(&young)).await.unwrap().state,
        VmState::Starting
    );
    assert_eq!(
        e.lifecycle.status(&shared(&old)).await.unwrap().state,
        VmState::Failed
    );
    // ensure_running leaves the young one to the instance driving it.
    let row = e.lifecycle.ensure_running(&shared(&young)).await.unwrap();
    assert_eq!((row.state, row.pending), (VmState::Starting, None));
    assert_eq!(e.driver.count("start"), 0);
}

#[tokio::test]
async fn the_shared_flag_is_not_written_under_a_live_claim() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let key = isolated(&user, &agent);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    let change = Change {
        isolated: true,
        shared_enabled: true,
        expected_version: 0,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(&user, &agent, &change)
        .await
        .unwrap();
    let until = e.clock.now_secs() + 300;
    set_claim(&e.admin, &user, &vm.id, "running", ("pause", until)).await;
    let before = e.lifecycle.status(&key).await.unwrap();

    let err = e.lifecycle.ensure_desktop(&key, &agent).await.unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Unavailable, "vm_busy"));
    assert_eq!(e.lifecycle.status(&key).await.unwrap(), before);
    assert!(!before.shared_enabled);
}
