//! `PgStore` against a real database (skipped without `DATABASE_URL`, which CI sets): row-level
//! security, optimistic concurrency and the one-event-per-state-change rule.
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{isolated, shared, IMAGE, T0};
use computer_runtime::clock::FakeClock;
use computer_runtime::config::IdleTimers;
use computer_runtime::control::{Action, ControlError, ControlState, IDLE_SECS};
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::{VmKind, VmState};
use computer_runtime::pg::PgStore;
use computer_runtime::settings::Change;
use sqlx::postgres::{PgPool, PgPoolOptions};
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};
use tonic::Code;

/// `Lifecycle::idle_tick` sweeps every VM in the database, so the idle test's advanced clock
/// would pause VMs that other tests just started. The idle test takes this exclusively; all
/// other tests hold it shared, so they still run in parallel with each other.
static IDLE_SWEEP: RwLock<()> = RwLock::const_new(());

/// Shared hold for tests whose VMs must not be swept by the idle test.
async fn vms_undisturbed() -> RwLockReadGuard<'static, ()> {
    IDLE_SWEEP.read().await
}

/// Exclusive hold for the test that runs `idle_tick` over the whole database.
async fn sweeping_all_vms() -> RwLockWriteGuard<'static, ()> {
    IDLE_SWEEP.write().await
}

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
    let store = PgStore::from_pool(service);
    let lifecycle = Arc::new(
        Lifecycle::new(
            Arc::new(store.clone()),
            driver.clone(),
            clock.clone(),
            IMAGE.into(),
        )
        .with_settings(Arc::new(store.clone()))
        .with_locks(Arc::new(store)),
    );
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
    let _guard = vms_undisturbed().await;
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

    let mut reasons: Vec<String> = events(&e.admin, &vm.id)
        .await
        .into_iter()
        .map(|(_, _, r)| r)
        .collect();
    reasons.sort();
    assert_eq!(reasons, ["create", "hibernate", "pause", "started", "wake"]);
}

/// Adds a second agent owned by `user`.
async fn add_agent(pool: &PgPool, user: &str) -> String {
    let agent = ulid();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(&agent)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    agent
}

#[tokio::test]
async fn desktops_get_distinct_stable_displays_and_follow_start_and_stop() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let b = add_agent(&e.admin, &user).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();

    // Racing allocations for two agents never share a display; repeats keep the agent's own.
    let calls: Vec<_> = [&a, &b, &a, &b]
        .into_iter()
        .map(|agent| {
            let (lc, key, agent) = (e.lifecycle.clone(), shared(&user), agent.clone());
            tokio::spawn(async move {
                let row = lc.ensure_desktop(&key, &agent).await.unwrap().0;
                (agent, row.display)
            })
        })
        .collect();
    let mut seen = std::collections::HashMap::new();
    for c in calls {
        let (agent, display) = c.await.unwrap();
        assert_eq!(*seen.entry(agent).or_insert(display), display);
    }
    let mut displays: Vec<i32> = seen.values().copied().collect();
    displays.sort_unstable();
    assert_eq!(displays, vec![1, 2]);

    e.lifecycle.stop_desktop(&shared(&user), &a).await.unwrap();
    let states: Vec<(String, String)> = sqlx::query_as(
        "SELECT agent_id::text, state FROM computer.desktop WHERE vm_id = $1::text ORDER BY display",
    )
    .bind(&vm.id)
    .fetch_all(&e.admin)
    .await
    .unwrap();
    let state_of = |agent: &str| states.iter().find(|(id, _)| id == agent).unwrap().1.clone();
    assert_eq!(
        (state_of(&a), state_of(&b)),
        ("closed".into(), "active".into())
    );
}

#[tokio::test]
async fn a_desktop_for_an_agent_the_user_does_not_own_is_refused() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let (_, foreign) = seed(&e.admin).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let err = e
        .lifecycle
        .ensure_desktop(&shared(&user), &foreign)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
}

/// Payloads of the `computer.control_changed` state changes of `agent`, in version order.
async fn control_events(pool: &PgPool, agent: &str) -> Vec<serde_json::Value> {
    let rows: Vec<(serde_json::Value,)> = sqlx::query_as(
        "SELECT payload FROM event_log.event WHERE type = 'computer.control_changed' \
         AND agent_id = $1::text AND payload->>'reason' <> 'idle_warning' \
         ORDER BY (payload->>'version')::int",
    )
    .bind(agent)
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter().map(|r| r.0).collect()
}

#[tokio::test]
async fn control_lock_changes_are_versioned_and_append_one_event_each() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let c = &e.lifecycle.control;
    assert_eq!(c.get(&user, &agent).await.unwrap().version, 0);
    let held = c
        .apply(&user, &agent, Action::TakeOver, Some(0))
        .await
        .unwrap();
    assert_eq!((held.state, held.version), (ControlState::User, 1));
    let stale = c
        .apply(&user, &agent, Action::HandBack, Some(0))
        .await
        .unwrap_err();
    assert!(matches!(stale, ControlError::Conflict(cur) if cur.version == 1));
    let back = c
        .apply(&user, &agent, Action::HandBack, Some(1))
        .await
        .unwrap();
    assert_eq!(
        (back.state, back.version, back.expires_at),
        (ControlState::Agent, 2, None)
    );
    let ev = control_events(&e.admin, &agent).await;
    let shape: Vec<(String, String, i64)> = ev
        .iter()
        .map(|p| {
            (
                p["to"].as_str().unwrap().into(),
                p["reason"].as_str().unwrap().into(),
                p["version"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        shape,
        vec![
            ("user".to_string(), "take_over".to_string(), 1),
            ("agent".to_string(), "hand_back".to_string(), 2)
        ]
    );
    assert_eq!(ev[0]["holder"], user.as_str());
    assert_eq!(ev[1]["holder"], agent.as_str());
}

#[tokio::test]
async fn concurrent_take_overs_with_one_expected_version_have_one_winner() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let l = e.lifecycle.clone();
            let (u, a) = (user.clone(), agent.clone());
            tokio::spawn(async move { l.control.apply(&u, &a, Action::TakeOver, Some(0)).await })
        })
        .collect();
    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap());
    }
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results
        .iter()
        .filter_map(|r| r.as_ref().err())
        .all(|e| matches!(e, ControlError::Conflict(_))));
    assert_eq!(control_events(&e.admin, &agent).await.len(), 1);
}

#[tokio::test]
async fn control_lock_is_tenant_isolated_and_needs_an_owned_agent() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    let c = &e.lifecycle.control;
    // Another tenant cannot lock this agent...
    let err = c
        .apply(&other, &agent, Action::TakeOver, None)
        .await
        .unwrap_err();
    assert_eq!(err, ControlError::AgentNotOwned);
    // ...nor see its lock once the owner holds it.
    c.apply(&user, &agent, Action::TakeOver, None)
        .await
        .unwrap();
    let seen = c.get(&other, &agent).await.unwrap();
    assert_eq!((seen.state, seen.version), (ControlState::Agent, 0));
}

#[tokio::test]
async fn expired_locks_return_to_the_agent_and_user_holds_are_warned_first() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let c = &e.lifecycle.control;
    c.apply(&user, &agent, Action::TakeOver, None)
        .await
        .unwrap();
    e.clock.advance(IDLE_SECS - 30);
    c.tick().await;
    let warned: (i64,) = sqlx::query_as(
        "SELECT count(*) FROM event_log.event WHERE type = 'computer.control_changed' \
         AND agent_id = $1::text AND payload->>'reason' = 'idle_warning'",
    )
    .bind(&agent)
    .fetch_one(&e.admin)
    .await
    .unwrap();
    assert_eq!(warned.0, 1);
    assert_eq!(
        c.get(&user, &agent).await.unwrap().state,
        ControlState::User
    );
    e.clock.advance(30);
    c.tick().await;
    let row = c.get(&user, &agent).await.unwrap();
    assert_eq!((row.state, row.version), (ControlState::Agent, 2));
    let ev = control_events(&e.admin, &agent).await;
    assert_eq!(ev.last().unwrap()["reason"], "idle_timeout");
}

/// Payloads of the `computer.settings_changed` events of `agent`, in version order.
async fn settings_events(pool: &PgPool, agent: &str) -> Vec<serde_json::Value> {
    let mut rows: Vec<(serde_json::Value,)> = sqlx::query_as(
        "SELECT payload FROM event_log.event WHERE type = 'computer.settings_changed' \
         AND payload->>'agent_id' = $1 AND source = 'computer-runtime' AND trust = 'system'",
    )
    .bind(agent)
    .fetch_all(pool)
    .await
    .unwrap();
    rows.sort_by_key(|(p,)| p["version"].as_i64());
    rows.into_iter().map(|(p,)| p).collect()
}

#[tokio::test]
async fn settings_are_versioned_audited_and_decide_placement() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let defaults = e.lifecycle.settings(&user, &agent).await.unwrap();
    assert_eq!((defaults.isolated, defaults.version), (false, 0));
    assert_eq!(
        e.lifecycle.place(&user, &agent).await.unwrap().key.kind,
        VmKind::Shared
    );

    let change = |isolated, shared_enabled, expected_version| Change {
        isolated,
        shared_enabled,
        expected_version,
    };
    let saved = e
        .lifecycle
        .update_settings(&user, &agent, &change(true, true, 0))
        .await
        .unwrap();
    assert_eq!(
        (saved.isolated, saved.shared_enabled, saved.version),
        (true, true, 1)
    );
    let stale = e
        .lifecycle
        .update_settings(&user, &agent, &change(false, false, 0))
        .await
        .unwrap_err();
    assert_eq!(stale.code(), Code::Aborted);
    assert_eq!(
        e.lifecycle.place(&user, &agent).await.unwrap().key.kind,
        VmKind::Isolated
    );
    e.lifecycle
        .update_settings(&user, &agent, &change(false, true, 1))
        .await
        .unwrap();

    let events = settings_events(&e.admin, &agent).await;
    let versions: Vec<_> = events
        .iter()
        .map(|p| p["version"].as_i64().unwrap())
        .collect();
    assert_eq!(
        versions,
        [1, 2],
        "one event per saved change, none for the refused one"
    );
}

#[tokio::test]
async fn settings_cannot_be_saved_for_an_agent_the_user_does_not_own() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let (_, foreign) = seed(&e.admin).await;
    let err = e
        .lifecycle
        .update_settings(
            &user,
            &foreign,
            &Change {
                isolated: true,
                shared_enabled: false,
                expected_version: 0,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(settings_events(&e.admin, &foreign).await.len(), 0);
}
