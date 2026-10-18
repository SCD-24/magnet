//! `PgStore` against a real database (skipped without `DATABASE_URL`, which CI sets): row-level
//! security, optimistic concurrency and the one-event-per-state-change rule.
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{isolated, scoped, shared, IMAGE, T0};
use computer_runtime::clock::{Clock, FakeClock};
use computer_runtime::config::IdleTimers;
use computer_runtime::control::{Action, ControlError, ControlState, IDLE_SECS};
use computer_runtime::driver::FakeDriver;
use computer_runtime::execute::{hash_of, input_of, ActionRequest, Outcome};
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
        .with_actions(Arc::new(store.clone()))
        .with_decision_ttl(60)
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

/// Rows of `sql` (one bind, `arg`) read as `platform_api_reader` scoped to `user`, so row-level
/// security applies as for the product's own readers (the plain login sees no event rows under
/// CI's non-superuser `DATABASE_URL`).
async fn read_events<T>(pool: &PgPool, user: &str, sql: &str, arg: &str) -> Vec<T>
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
{
    let mut tx = scoped(pool, "platform_api_reader", user).await;
    let rows = sqlx::query_as(sql)
        .bind(arg)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    rows
}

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
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let states: Vec<(String, String)> = sqlx::query_as(
        "SELECT agent_id::text, state FROM computer.desktop WHERE vm_id = $1::text ORDER BY display",
    )
    .bind(&vm.id)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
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
async fn control_events(pool: &PgPool, user: &str, agent: &str) -> Vec<serde_json::Value> {
    let rows: Vec<(serde_json::Value,)> = read_events(
        pool,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.control_changed' \
         AND agent_id = $1::text AND payload->>'reason' <> 'idle_warning' \
         ORDER BY (payload->>'version')::int",
        agent,
    )
    .await;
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
    let ev = control_events(&e.admin, &user, &agent).await;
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
    assert_eq!(control_events(&e.admin, &user, &agent).await.len(), 1);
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
    let warned: Vec<(i64,)> = read_events(
        &e.admin,
        &user,
        "SELECT count(*) FROM event_log.event WHERE type = 'computer.control_changed' \
         AND agent_id = $1::text AND payload->>'reason' = 'idle_warning'",
        &agent,
    )
    .await;
    assert_eq!(warned[0].0, 1);
    assert_eq!(
        c.get(&user, &agent).await.unwrap().state,
        ControlState::User
    );
    e.clock.advance(30);
    c.tick().await;
    let row = c.get(&user, &agent).await.unwrap();
    assert_eq!((row.state, row.version), (ControlState::Agent, 2));
    let ev = control_events(&e.admin, &user, &agent).await;
    assert_eq!(ev.last().unwrap()["reason"], "idle_timeout");
}

/// Payloads of the `computer.settings_changed` events of `agent`, in version order.
async fn settings_events(pool: &PgPool, user: &str, agent: &str) -> Vec<serde_json::Value> {
    let mut rows: Vec<(serde_json::Value,)> = read_events(
        pool,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.settings_changed' \
         AND payload->>'agent_id' = $1 AND source = 'computer-runtime' AND trust = 'system'",
        agent,
    )
    .await;
    rows.sort_by_key(|(p,)| p["version"].as_i64());
    rows.into_iter().map(|(p,)| p).collect()
}

#[tokio::test]
async fn shared_access_follows_the_stored_setting_on_an_isolated_vm() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let key = isolated(&user, &agent);
    let change = |shared_enabled, expected_version| Change {
        isolated: true,
        shared_enabled,
        expected_version,
    };

    // No settings row: off.
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    assert!(!e.lifecycle.shared_access(&vm, &agent).await.unwrap());

    // On: read live from computer.agent_settings, before any wake.
    e.lifecycle
        .update_settings(&user, &agent, &change(true, 0))
        .await
        .unwrap();
    assert!(e.lifecycle.shared_access(&vm, &agent).await.unwrap());
    let (_, _) = e.lifecycle.ensure_desktop(&key, &agent).await.unwrap();
    let synced = e.lifecycle.status(&key).await.unwrap();
    assert!(synced.shared_enabled);
    assert_eq!(synced.version, vm.version + 1);

    // Off again: denied at once, and the column follows at the next ensure_desktop.
    e.lifecycle
        .update_settings(&user, &agent, &change(false, 1))
        .await
        .unwrap();
    assert!(!e.lifecycle.shared_access(&synced, &agent).await.unwrap());
    e.lifecycle.ensure_desktop(&key, &agent).await.unwrap();
    let off = e.lifecycle.status(&key).await.unwrap();
    assert!(!off.shared_enabled);
    assert_eq!(off.version, synced.version + 1);

    // A shared VM always has the folder.
    let shared_vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert!(e.lifecycle.shared_access(&shared_vm, &agent).await.unwrap());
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

    let events = settings_events(&e.admin, &user, &agent).await;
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
    let (owner, foreign) = seed(&e.admin).await;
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
    assert_eq!(settings_events(&e.admin, &owner, &foreign).await.len(), 0);
}

/// Seeds an `outcome` decision for `user`'s `agent` with the Action Hash of a click, decided
/// `age` seconds before the test clock; returns the request that executes it.
async fn seed_decision(e: &Env, user: &str, agent: &str, outcome: &str, age: i64) -> ActionRequest {
    let (decision, request, task) = (ulid(), ulid(), ulid());
    let tool = "computer@1:click";
    let hash = hash_of(
        user,
        agent,
        &task,
        tool,
        "",
        "",
        &serde_json::json!({ "button": "1" }),
    );
    // Decisions are written by the policy engine, whose table owner is the only role that may.
    let mut tx = scoped(&e.admin, "policy_owner", user).await;
    sqlx::query(
        "INSERT INTO policy.policy_decision (id, user_id, agent_id, task_id, action_hash, \
         outcome, stage, reason, decided_at, request_id, tool_ref) \
         VALUES ($1::text, $2::text, $3::text, $4::text, $5, $6, 's', 'r', \
         to_timestamp($7::bigint), $8::text, $9)",
    )
    .bind(&decision)
    .bind(user)
    .bind(agent)
    .bind(&task)
    .bind(hash.to_vec())
    .bind(outcome)
    .bind(e.clock.now_secs() - age)
    .bind(&request)
    .bind(tool)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    ActionRequest {
        decision_id: decision,
        request_id: request,
        task_id: task,
        user_id: user.into(),
        agent_id: agent.into(),
        tool_ref: tool.into(),
        action_hash: hash,
    }
}

fn click() -> computer_runtime::execute::Input {
    input_of("computer@1:click", &serde_json::json!({ "button": "1" })).unwrap()
}

/// `(type, reason)` of the action audit events of `agent`, with the payload checked to carry no
/// arguments.
async fn action_events(pool: &PgPool, user: &str, agent: &str) -> Vec<(String, Option<String>)> {
    let rows: Vec<(String, serde_json::Value)> = read_events(
        pool,
        user,
        "SELECT type, payload FROM event_log.event WHERE agent_id = $1::text \
         AND type IN ('computer.action_executed', 'computer.action_refused') \
         AND source = 'computer-runtime' AND trust = 'system' ORDER BY id::text COLLATE \"C\"",
        agent,
    )
    .await;
    rows.into_iter()
        .map(|(t, p)| {
            assert!(p.get("arguments").is_none());
            (t, p["reason"].as_str().map(str::to_string))
        })
        .collect()
}

/// Status of the execution of `decision`, read as `computer_service` scoped to `user`.
async fn execution_status(pool: &PgPool, user: &str, decision: &str) -> Option<String> {
    let mut tx = scoped(pool, "computer_service", user).await;
    let status = sqlx::query_scalar(
        "SELECT status FROM computer.action_execution WHERE decision_id = $1::text",
    )
    .bind(decision)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    status
}

#[tokio::test]
async fn an_allow_decision_executes_once_and_replays_are_answered_from_the_record() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 5).await;
    e.lifecycle.execute_action(&req, &click()).await.unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("executed")
    );
    // A different action hash for the same decision is a mismatch, not a replay.
    let mut forged = req.clone();
    forged.action_hash = [9; 32];
    let err = e
        .lifecycle
        .execute_action(&forged, &click())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_mismatch");
    // Asked again, even long after the decision expired: answered, not run, nothing appended
    // beyond the mismatch refusal above.
    e.clock.advance(3600);
    match e.lifecycle.execute_action(&req, &click()).await.unwrap() {
        Outcome::Replayed(summary) => {
            assert!(summary.contains("computer@1:click"));
            assert!(!summary.contains("button"));
        }
        Outcome::Executed => panic!("a replay must not execute again"),
    }
    let mut events = action_events(&e.admin, &user, &agent).await;
    events.sort();
    assert_eq!(
        events,
        [
            ("computer.action_executed".to_string(), None),
            (
                "computer.action_refused".to_string(),
                Some("decision_mismatch".to_string())
            ),
        ]
    );
}

#[tokio::test]
async fn a_superseded_decision_is_refused_as_expired() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let superseded = seed_decision(&e, &user, &agent, "allow", 0).await;
    let mut tx = scoped(&e.admin, "policy_owner", &user).await;
    sqlx::query("UPDATE policy.policy_decision SET superseded_at = now() WHERE id = $1::text")
        .bind(&superseded.decision_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let err = e
        .lifecycle
        .execute_action(&superseded, &click())
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(
        execution_status(&e.admin, &user, &superseded.decision_id).await,
        None
    );
}

#[tokio::test]
async fn concurrent_executions_of_one_decision_have_one_winner() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let mut tasks = Vec::new();
    for _ in 0..6 {
        let (l, r) = (e.lifecycle.clone(), req.clone());
        tasks.push(tokio::spawn(
            async move { l.execute_action(&r, &click()).await },
        ));
    }
    let (mut ran, mut refused) = (0, 0);
    for t in tasks {
        match t.await.unwrap() {
            Ok(Outcome::Executed) => ran += 1,
            // A loser that arrives after the winner finished is answered from the record.
            Ok(Outcome::Replayed(_)) => {}
            Err(s) => {
                assert_eq!(s.message(), "decision_used");
                refused += 1;
            }
        }
    }
    assert_eq!(ran, 1);
    let events = action_events(&e.admin, &user, &agent).await;
    assert_eq!(
        events
            .iter()
            .filter(|(t, _)| t == "computer.action_executed")
            .count(),
        1
    );
    // Only the in-flight losers are refused and audited.
    assert_eq!(events.len(), 1 + refused);
}

#[tokio::test]
async fn stale_non_allow_and_forged_requests_are_refused_and_audited() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let stale = seed_decision(&e, &user, &agent, "allow", 120).await;
    let asked = seed_decision(&e, &user, &agent, "ask", 0).await;
    let mut forged = seed_decision(&e, &user, &agent, "allow", 0).await;
    forged.action_hash = [9; 32];
    for (req, reason) in [
        (&stale, "decision_expired"),
        (&asked, "decision_not_allowed"),
        (&forged, "decision_mismatch"),
    ] {
        let err = e.lifecycle.execute_action(req, &click()).await.unwrap_err();
        assert_eq!(err.code(), Code::FailedPrecondition);
        assert_eq!(err.message(), reason);
        assert_eq!(
            execution_status(&e.admin, &user, &req.decision_id).await,
            None
        );
    }
    let reasons: Vec<_> = action_events(&e.admin, &user, &agent)
        .await
        .into_iter()
        .map(|(_, r)| r.unwrap())
        .collect();
    assert_eq!(reasons.len(), 3);
}

#[tokio::test]
async fn another_users_decision_is_invisible_and_a_user_hold_blocks_execution() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, other_agent) = seed(&e.admin).await;
    let theirs = seed_decision(&e, &other, &other_agent, "allow", 0).await;
    let mut forged = theirs.clone();
    forged.user_id = user.clone();
    forged.agent_id = agent.clone();
    let err = e
        .lifecycle
        .execute_action(&forged, &click())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_not_found");
    assert_eq!(
        execution_status(&e.admin, &other, &theirs.decision_id).await,
        None
    );

    let mine = seed_decision(&e, &user, &agent, "allow", 0).await;
    e.lifecycle
        .control
        .apply(&user, &agent, Action::TakeOver, None)
        .await
        .unwrap();
    let err = e
        .lifecycle
        .execute_action(&mine, &click())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(
        execution_status(&e.admin, &user, &mine.decision_id).await,
        None
    );
    e.lifecycle
        .control
        .apply(&user, &agent, Action::HandBack, None)
        .await
        .unwrap();
    e.lifecycle.execute_action(&mine, &click()).await.unwrap();
}
