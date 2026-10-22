//! VM lifecycle against Postgres: creation, tenancy, idle steps and claims.

use std::time::Duration;

use async_trait::async_trait;
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::{DriverError, FakeDriver, VmDriver, VmSpec};
use computer_runtime::machine::{RestorePath, Transition, VmState};
use computer_runtime::settings::Change;
use sqlx::postgres::PgPool;
use std::sync::Arc;
use tokio::sync::Semaphore;
use tonic::Code;

use crate::common::pg::{
    env, env_with, read_events, seed, sweeping_all_vms, timed_env, ulid, vms_undisturbed,
};
use crate::common::{isolated, scoped, shared, IMAGE};

/// `(from, to, reason)` of every `computer.state_changed` event of `vm_id`, sorted (event ids
/// are not ordered within one millisecond).
async fn events(pool: &PgPool, user: &str, vm_id: &str) -> Vec<(Option<String>, String, String)> {
    let rows: Vec<(serde_json::Value,)> = read_events(
        pool,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.state_changed' \
         AND payload->>'vm_id' = $1 AND source = 'computer-runtime' AND trust = 'system' \
         ",
        vm_id,
    )
    .await;
    let mut out: Vec<_> = rows
        .into_iter()
        .map(|(p,)| {
            let s = |k: &str| p[k].as_str().map(str::to_owned);
            (s("from"), s("to").unwrap(), s("reason").unwrap())
        })
        .collect();
    out.sort();
    out
}

#[tokio::test]
async fn concurrent_ensure_running_starts_one_vm() {
    let _guard = vms_undisturbed().await;
    let start_gate = Gate::new();
    let sg = start_gate.clone();
    let Some(e) = env_with(move |inner| {
        Arc::new(GatedDriver {
            inner,
            start: sg,
            reset: Gate::new(),
        })
    })
    .await
    else {
        return;
    };
    let (user, _) = seed(&e.admin).await;
    let mut calls = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let lc = e.lifecycle.clone();
        let key = shared(&user);
        calls.spawn(async move { lc.ensure_running(&key).await });
    }
    // One caller creates the VM and is held in the driver; the other seven all see its live
    // start claim and return the STARTING row without driving anything.
    entered(&start_gate).await;
    let mut ids = std::collections::HashSet::new();
    for _ in 0..7 {
        let row = within(calls.join_next()).await.unwrap().unwrap().unwrap();
        assert_eq!(row.state, VmState::Starting);
        ids.insert(row.id);
    }
    start_gate.release.add_permits(1);
    let row = within(calls.join_next()).await.unwrap().unwrap().unwrap();
    assert_eq!(row.state, VmState::Running);
    ids.insert(row.id);
    assert_eq!(ids.len(), 1);
    assert_eq!(e.driver.count("start"), 1);
    let vm = e.lifecycle.status(&shared(&user)).await.unwrap();
    assert_eq!(vm.state, VmState::Running);
    assert!(!vm.shared_enabled);
    assert_eq!(
        events(&e.admin, &user, &vm.id).await,
        vec![
            (None, "starting".into(), "create".into()),
            (Some("starting".into()), "running".into(), "started".into()),
        ]
    );
}

#[tokio::test]
async fn isolated_vm_requires_an_owned_agent() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (_, others_agent) = seed(&e.admin).await;

    let vm = e
        .lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    assert_eq!(vm.agent_id.as_deref(), Some(agent.as_str()));
    assert!(!vm.shared_enabled);

    let err = e
        .lifecycle
        .ensure_running(&isolated(&user, &others_agent))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(e.driver.count("start"), 1);
}

#[tokio::test]
async fn tenants_cannot_see_each_others_vms() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (a, _) = seed(&e.admin).await;
    let (b, _) = seed(&e.admin).await;
    e.lifecycle.ensure_running(&shared(&a)).await.unwrap();
    assert_eq!(
        e.lifecycle.status(&shared(&b)).await.unwrap_err().code(),
        Code::NotFound
    );
}

#[tokio::test]
async fn idle_steps_each_append_one_event_and_wake_resumes() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let timers = IdleTimers {
        pause_after: 600,
        hibernate_after: 7_200,
        archive_after: 2_592_000,
    };
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();

    e.clock.advance(600);
    assert!(e.lifecycle.idle_tick(&timers).await >= 1);
    assert_eq!(
        e.lifecycle.status(&shared(&user)).await.unwrap().state,
        VmState::Paused
    );
    e.clock.advance(7_200 - 600);
    assert!(e.lifecycle.idle_tick(&timers).await >= 1);
    assert_eq!(
        e.lifecycle.status(&shared(&user)).await.unwrap().state,
        VmState::Hibernated
    );

    let woke = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert_eq!(woke.id, vm.id);
    assert_eq!(woke.state, VmState::Running);
    assert_eq!(e.driver.count("restore"), 1);

    let mut reasons: Vec<String> = events(&e.admin, &user, &vm.id)
        .await
        .into_iter()
        .map(|(_, _, r)| r)
        .collect();
    reasons.sort();
    assert_eq!(reasons, ["create", "hibernate", "pause", "started", "wake"]);
}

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

/// Sets a VM's state and claim directly, as another runtime instance mid-call would have.
async fn set_claim(pool: &PgPool, user: &str, id: &str, state: &str, claim: (&str, i64)) {
    let mut tx = scoped(pool, "computer_service", user).await;
    sqlx::query(
        "UPDATE computer.vm SET state = $3, pending_op = $4, pending_until = to_timestamp($5::bigint) \
         WHERE id = $1::text AND user_id = $2::text",
    )
    .bind(id)
    .bind(user)
    .bind(state)
    .bind(claim.0)
    .bind(claim.1)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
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

/// One driver operation's gate: `entered` is signalled when the call arrives, and the call then
/// waits for a `release` permit.
struct Gate {
    entered: Semaphore,
    release: Semaphore,
}

impl Gate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
        })
    }
}

/// Delegates to the fake driver, holding `start` and `reset` calls at their gates.
struct GatedDriver {
    inner: Arc<FakeDriver>,
    start: Arc<Gate>,
    reset: Arc<Gate>,
}

impl GatedDriver {
    async fn pass(gate: &Gate) {
        gate.entered.add_permits(1);
        gate.release.acquire().await.unwrap().forget();
    }
}

#[async_trait]
impl VmDriver for GatedDriver {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        Self::pass(&self.start).await;
        self.inner.start(vm).await
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.pause(vm).await
    }
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.resume(vm).await
    }
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.hibernate(vm).await
    }
    async fn restore(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.inner.restore(vm).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        Self::pass(&self.reset).await;
        self.inner.reset(vm).await
    }
}

/// Awaits `fut` for at most 10 real seconds, so a regression fails instead of hanging.
async fn within<T>(fut: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), fut)
        .await
        .expect("timed out")
}

async fn entered(gate: &Gate) {
    within(gate.entered.acquire()).await.unwrap().forget();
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
    seed_vm(&e.admin, &held, "running", Some(("pause", live))).await;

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
    assert_eq!(e.driver.calls().len(), 0);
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

#[tokio::test]
async fn a_failed_vm_is_retired_from_its_failure_time() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let timers = IdleTimers {
        pause_after: 600,
        hibernate_after: 7_200,
        archive_after: 2_592_000,
    };
    let key = shared(&user);
    e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.clock.advance(timers.archive_after - 10);
    e.driver.fail_on("restore");
    e.lifecycle.ensure_running(&key).await.unwrap_err();
    assert_eq!(
        e.lifecycle.status(&key).await.unwrap().state,
        VmState::Failed
    );

    e.clock.advance(30);
    e.lifecycle.idle_tick(&timers).await;
    assert_eq!(
        e.lifecycle.status(&key).await.unwrap().state,
        VmState::Failed
    );
    e.clock.advance(timers.archive_after - 30);
    e.lifecycle.idle_tick(&timers).await;
    assert_eq!(
        e.lifecycle.status(&key).await.unwrap().state,
        VmState::Archived
    );
}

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
