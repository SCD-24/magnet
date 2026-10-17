//! `PgStore` against a real database (skipped without `DATABASE_URL`, which CI sets): row-level
//! security, optimistic concurrency and the one-event-per-state-change rule.
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{isolated, shared, IMAGE, T0};
use computer_runtime::clock::FakeClock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use computer_runtime::pg::PgStore;
use sqlx::postgres::{PgPool, PgPoolOptions};
use tonic::Code;

fn ulid() -> String {
    ulid::Ulid::new().to_string()
}

struct Env {
    admin: PgPool,
    lifecycle: Arc<Lifecycle>,
    driver: Arc<FakeDriver>,
    clock: Arc<FakeClock>,
}

/// Connects the store as `computer_service` (so row-level security applies) and a plain pool
/// for seeding and inspection; `None` when `DATABASE_URL` is unset.
/// Panics instead when `REQUIRE_INTEGRATION_SERVICES=1`, so CI never skips silently.
async fn env() -> Option<Env> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        assert!(
            std::env::var("REQUIRE_INTEGRATION_SERVICES").as_deref() != Ok("1"),
            "DATABASE_URL must be set when REQUIRE_INTEGRATION_SERVICES=1"
        );
        eprintln!("DATABASE_URL unset: skipping DB test");
        return None;
    };
    eprintln!("DB TEST EXECUTING against DATABASE_URL");
    let admin = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .unwrap();
    let service = PgPoolOptions::new()
        .max_connections(8)
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE computer_service")
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .unwrap();
    let driver = Arc::new(FakeDriver::new());
    // Real wall-clock base, so VMs left by other runs never look idle to this run.
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs(),
    )
    .unwrap();
    let clock = Arc::new(FakeClock::new(now.max(T0)));
    let lifecycle = Arc::new(Lifecycle::new(
        Arc::new(PgStore::from_pool(service)),
        driver.clone(),
        clock.clone(),
        IMAGE.into(),
    ));
    Some(Env {
        admin,
        lifecycle,
        driver,
        clock,
    })
}

/// Seeds a user owning one agent; returns `(user, agent)`.
async fn seed(pool: &PgPool) -> (String, String) {
    let (user, agent) = (ulid(), ulid());
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(&user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO registry.\"user\" (id, username) VALUES ($1::text, $2)")
        .bind(&user)
        .bind(format!("crt-{user}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(&agent)
    .bind(&user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    (user, agent)
}

/// `(from, to, reason)` of every `computer.state_changed` event of `vm_id`, sorted (event ids
/// are not ordered within one millisecond).
async fn events(pool: &PgPool, vm_id: &str) -> Vec<(Option<String>, String, String)> {
    let rows: Vec<(serde_json::Value,)> = sqlx::query_as(
        "SELECT payload FROM event_log.event WHERE type = 'computer.state_changed' \
         AND payload->>'vm_id' = $1 AND source = 'computer-runtime' AND trust = 'system' \
         ",
    )
    .bind(vm_id)
    .fetch_all(pool)
    .await
    .unwrap();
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
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    e.driver.set_delay(Duration::from_millis(20));
    let calls: Vec<_> = (0..8)
        .map(|_| {
            let lc = e.lifecycle.clone();
            let key = shared(&user);
            tokio::spawn(async move { lc.ensure_running(&key).await })
        })
        .collect();
    let mut ids = std::collections::HashSet::new();
    for c in calls {
        ids.insert(c.await.unwrap().unwrap().id);
    }
    assert_eq!(ids.len(), 1);
    assert_eq!(e.driver.count("start"), 1);
    let vm = e.lifecycle.status(&shared(&user)).await.unwrap();
    assert_eq!(vm.state, VmState::Running);
    assert!(!vm.shared_enabled);
    assert_eq!(
        events(&e.admin, &vm.id).await,
        vec![
            (None, "starting".into(), "create".into()),
            (Some("starting".into()), "running".into(), "started".into()),
        ]
    );
}

#[tokio::test]
async fn isolated_vm_requires_an_owned_agent() {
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

    let mut reasons: Vec<String> = events(&e.admin, &vm.id)
        .await
        .into_iter()
        .map(|(_, _, r)| r)
        .collect();
    reasons.sort();
    assert_eq!(reasons, ["create", "hibernate", "pause", "started", "wake"]);
}
