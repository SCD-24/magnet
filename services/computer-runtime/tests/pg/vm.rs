//! VM lifecycle against Postgres: creation, tenancy, idle steps and claims.

mod archive;
mod claims;
mod delete;
mod erase;
mod fresh_root;
mod lease;
mod vmm_lost;

use std::time::Duration;

use async_trait::async_trait;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::{DriverError, FakeDriver, Restored, VmDriver, VmSpec};
use computer_runtime::machine::VmState;
use computer_runtime::store::VmStore;
use sqlx::postgres::PgPool;
use std::sync::Arc;
use tokio::sync::Semaphore;
use tonic::Code;

use crate::common::pg::{
    env, env_with, read_events, seed, sweeping_all_vms, ulid, vms_undisturbed,
};
use crate::common::{isolated, scoped, shared};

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

#[tokio::test]
async fn the_image_digest_is_stored_at_cold_boot_and_a_rebuilt_image_resets_the_vm_on_wake() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    e.driver.set_image_digest(Some("digest-a"));
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let stored = e.lifecycle.status(&shared(&user)).await.unwrap();
    assert_eq!(stored.image_digest.as_deref(), Some("digest-a"));

    e.driver.set_image_digest(Some("digest-b"));
    e.lifecycle.sleep(&shared(&user)).await.unwrap();
    let reset = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert_eq!(
        (reset.id.as_str(), reset.state),
        (vm.id.as_str(), VmState::Running)
    );
    assert_eq!(e.driver.count("reset"), 1);
    let stored = e.lifecycle.status(&shared(&user)).await.unwrap();
    assert_eq!(stored.image_digest.as_deref(), Some("digest-b"));
}

#[tokio::test]
async fn computer_service_counts_vms_per_image_version_across_users() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let version = format!("img-{}", ulid());
    for _ in 0..2 {
        let (user, _) = seed(&e.admin).await;
        let row = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
        e.store
            .set_image(&row, &version, None)
            .await
            .unwrap()
            .unwrap();
    }

    let counts = e.store.image_version_counts().await.unwrap();
    let ours: Vec<_> = counts
        .iter()
        .filter(|c| c.image_version == version)
        .collect();
    assert_eq!(ours.len(), 1, "{counts:?}");
    assert_eq!(ours[0].count, 2);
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
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.inner.restore(vm).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        Self::pass(&self.reset).await;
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

/// Awaits `fut` for at most 10 real seconds, so a regression fails instead of hanging.
async fn within<T>(fut: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), fut)
        .await
        .expect("timed out")
}

async fn entered(gate: &Gate) {
    within(gate.entered.acquire()).await.unwrap().forget();
}
