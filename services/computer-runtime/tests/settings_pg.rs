//! Per-agent computer settings and VM placement against a real database (skipped without
//! `DATABASE_URL`, which CI sets): versioning, the one-event-per-save audit rule, row-level
//! security, concurrency and placement through `Lifecycle` with the real `PgStore`.
mod common;

use std::sync::Arc;

use async_trait::async_trait;
use common::{isolated, scoped, shared, IMAGE, T0};
use computer_runtime::clock::FakeClock;
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmKind;
use computer_runtime::pg::PgStore;
use computer_runtime::settings::{Change, Settings, SettingsStore};
use computer_runtime::store::{StoreError, VmKey, VmRow};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{Postgres, Transaction};
use tonic::Code;

// `PgStore` implements both `VmStore` and `SettingsStore`, which share method names, so the
// VM-store calls are qualified here instead of importing the trait.
async fn vm_by_key(store: &PgStore, key: &VmKey) -> Option<VmRow> {
    computer_runtime::store::VmStore::get(store, key)
        .await
        .unwrap()
}

async fn vm_by_id(store: &PgStore, user: &str, id: &str) -> Option<VmRow> {
    computer_runtime::store::VmStore::get_by_id(store, user, id)
        .await
        .unwrap()
}

fn ulid() -> String {
    ulid::Ulid::generate().to_string()
}

struct Env {
    admin: PgPool,
    store: PgStore,
    lifecycle: Arc<Lifecycle>,
    driver: Arc<FakeDriver>,
    clock: Arc<FakeClock>,
}

/// Connects the store as `computer_service` (so row-level security applies) and a plain pool
/// for seeding and inspection; `None` when `DATABASE_URL` is unset.
/// Panics instead when `REQUIRE_INTEGRATION_SERVICES=1`, so CI never skips silently.
/// Refuses any database whose name does not end in `_test`.
async fn env() -> Option<Env> {
    let Some(url) = service_kit::test_db::database_url() else {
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
    common::pg::assert_test_db(&admin).await;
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
    common::pg::assert_test_db(&service).await;
    let driver = Arc::new(FakeDriver::new());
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
        .with_settings(Arc::new(store.clone())),
    );
    Some(Env {
        admin,
        store,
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
    add_agent(&mut tx, &user, &agent).await;
    tx.commit().await.unwrap();
    (user, agent)
}

async fn add_agent(tx: &mut Transaction<'_, Postgres>, user: &str, agent: &str) {
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(agent)
    .bind(user)
    .execute(&mut **tx)
    .await
    .unwrap();
}

/// Gives `user` one more agent.
async fn extra_agent(pool: &PgPool, user: &str) -> String {
    let agent = ulid();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    add_agent(&mut tx, user, &agent).await;
    tx.commit().await.unwrap();
    agent
}

fn change(isolated: bool, shared_enabled: bool, expected_version: i32) -> Change {
    Change {
        isolated,
        shared_enabled,
        expected_version,
        ..Change::default()
    }
}

/// `(trust, source, user_id, payload)` of every `computer.settings_changed` event of `agent`,
/// ordered by payload version. Read as `platform_api_reader` scoped to the owning `user`, so
/// row-level security applies exactly as for the product's own readers (the plain login sees
/// no event rows under CI's non-superuser `DATABASE_URL`).
async fn audit(
    pool: &PgPool,
    user: &str,
    agent: &str,
) -> Vec<(String, String, String, serde_json::Value)> {
    let mut tx = scoped(pool, "platform_api_reader", user).await;
    let mut rows: Vec<(String, String, String, serde_json::Value)> = sqlx::query_as(
        "SELECT trust, source, user_id::text, payload FROM event_log.event \
         WHERE type = 'computer.settings_changed' AND agent_id = $1::text",
    )
    .bind(agent)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows.sort_by_key(|r| r.3["version"].as_i64());
    rows
}

/// Whether `r` failed with `insufficient_privilege` (row-level security refusal).
fn refused<T>(r: &Result<T, sqlx::Error>) -> bool {
    match r {
        Err(e) => {
            e.as_database_error()
                .and_then(sqlx::error::DatabaseError::code)
                .as_deref()
                == Some("42501")
        }
        Ok(_) => false,
    }
}

const EVENT_INSERT: &str = "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, \
     occurred_at, user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, '{}'::jsonb, \
     now(), $4::text, $5, $6)";

#[tokio::test]
async fn no_row_means_defaults_and_versions_chain_with_conflicts_keeping_current() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    assert_eq!(e.store.get(&user, &agent).await.unwrap(), Settings::DEFAULT);
    assert_eq!(Settings::DEFAULT.version, 0);

    let v1 = e
        .store
        .save(&user, &agent, &change(true, false, 0), 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        v1,
        Settings {
            isolated: true,
            shared_enabled: false,
            version: 1,
            ..Settings::DEFAULT
        }
    );
    let v2 = e
        .store
        .save(&user, &agent, &change(true, true, 1), 11)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(v2.version, 2);

    // Stale versions: create over an existing row, and update with an old or future version.
    for stale in [0, 1, 7] {
        assert_eq!(
            e.store
                .save(&user, &agent, &change(false, false, stale), 12)
                .await
                .unwrap(),
            None,
            "expected_version {stale}"
        );
    }
    assert_eq!(e.store.get(&user, &agent).await.unwrap(), v2);
    assert_eq!(
        audit(&e.admin, &user, &agent).await.len(),
        2,
        "no event on conflicts"
    );
}

#[tokio::test]
async fn each_save_appends_exactly_one_system_event_and_a_conflict_none() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    e.store
        .save(&user, &agent, &change(true, false, 0), 10)
        .await
        .unwrap()
        .unwrap();
    let after_one = audit(&e.admin, &user, &agent).await;
    assert_eq!(after_one.len(), 1);
    let (trust, source, owner, payload) = &after_one[0];
    assert_eq!(trust, "system");
    assert_eq!(source, "computer-runtime");
    assert_eq!(owner, &user);
    assert_eq!(
        payload,
        &serde_json::json!({
            "agent_id": agent,
            "isolated": true,
            "shared_enabled": false,
            "root_enabled": false,
            "version": 1,
            "vcpus": null,
            "mem_mib": null,
            "workspace_gib": null,
        })
    );

    assert_eq!(
        e.store
            .save(&user, &agent, &change(false, true, 0), 11)
            .await
            .unwrap(),
        None
    );
    assert_eq!(audit(&e.admin, &user, &agent).await.len(), 1);

    e.store
        .save(&user, &agent, &change(false, true, 1), 12)
        .await
        .unwrap()
        .unwrap();
    let after_two = audit(&e.admin, &user, &agent).await;
    assert_eq!(after_two.len(), 2);
    assert_eq!(
        after_two[1].3,
        serde_json::json!({
            "agent_id": agent,
            "isolated": false,
            "shared_enabled": true,
            "root_enabled": false,
            "version": 2,
            "vcpus": null,
            "mem_mib": null,
            "workspace_gib": null,
        })
    );
}

#[tokio::test]
async fn a_failing_event_insert_rolls_the_settings_row_back() {
    let Some(e) = env().await else { return };
    let (user, create_agent) = seed(&e.admin).await;
    let update_agent = extra_agent(&e.admin, &user).await;
    let v1 = e
        .store
        .save(&user, &update_agent, &change(false, false, 0), 10)
        .await
        .unwrap()
        .unwrap();

    // A trigger that only fires for this test's two agents, so parallel tests are unaffected.
    let name = format!("inject_{}", create_agent.to_lowercase());
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION public.{name}() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'injected event failure'; END $$"
    )))
    .execute(&e.admin)
    .await
    .unwrap();
    let created = sqlx::query(sqlx::AssertSqlSafe(format!(
        "CREATE TRIGGER {name} BEFORE INSERT ON event_log.event FOR EACH ROW \
         WHEN (NEW.agent_id::text IN ('{create_agent}', '{update_agent}')) \
         EXECUTE FUNCTION public.{name}()"
    )))
    .execute(&e.admin)
    .await;

    let create = e
        .store
        .save(&user, &create_agent, &change(true, true, 0), 11)
        .await;
    let update = e
        .store
        .save(&user, &update_agent, &change(true, true, 1), 12)
        .await;
    let create_after = e.store.get(&user, &create_agent).await;
    let update_after = e.store.get(&user, &update_agent).await;

    // Remove the injection before asserting, so a failure cannot leave it behind.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP TRIGGER IF EXISTS {name} ON event_log.event"
    )))
    .execute(&e.admin)
    .await
    .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP FUNCTION IF EXISTS public.{name}()"
    )))
    .execute(&e.admin)
    .await
    .unwrap();
    created.unwrap();

    assert!(matches!(create, Err(StoreError::Backend(_))), "{create:?}");
    assert!(matches!(update, Err(StoreError::Backend(_))), "{update:?}");
    assert_eq!(create_after.unwrap(), Settings::DEFAULT, "no row created");
    assert_eq!(update_after.unwrap(), v1, "row unchanged");
    assert_eq!(audit(&e.admin, &user, &create_agent).await.len(), 0);
    assert_eq!(audit(&e.admin, &user, &update_agent).await.len(), 1);

    // With the injection gone the same save succeeds.
    let ok = e
        .store
        .save(&user, &create_agent, &change(true, true, 0), 13)
        .await
        .unwrap();
    assert_eq!(ok.map(|s| s.version), Some(1));
}

#[tokio::test]
async fn the_event_policy_refuses_wrong_trust_wrong_source_and_another_tenant() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    let ty = "computer.settings_changed";

    // Control: the permitted shape is admitted.
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let ok = sqlx::query(EVENT_INSERT)
        .bind(ulid())
        .bind(&agent)
        .bind(ty)
        .bind(&user)
        .bind("computer-runtime")
        .bind("system")
        .execute(&mut *tx)
        .await;
    assert!(ok.is_ok(), "{ok:?}");
    tx.rollback().await.unwrap();

    // (trust, source, event user_id) - each differs from the permitted shape in one way.
    let cases = [
        ("user", "computer-runtime", &user),
        ("system", "platform-api", &user),
        ("system", "computer-runtime", &other),
    ];
    for (trust, source, event_user) in cases {
        let mut tx = scoped(&e.admin, "computer_service", &user).await;
        let r = sqlx::query(EVENT_INSERT)
            .bind(ulid())
            .bind(&agent)
            .bind(ty)
            .bind(event_user)
            .bind(source)
            .bind(trust)
            .execute(&mut *tx)
            .await;
        assert!(refused(&r), "{trust}/{source}/{event_user}: {r:?}");
        tx.rollback().await.unwrap();
    }
    assert_eq!(audit(&e.admin, &user, &agent).await.len(), 0);
}

#[tokio::test]
async fn direct_sql_cannot_write_settings_for_unowned_agents_or_change_the_owner() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, foreign) = seed(&e.admin).await;
    e.store
        .save(&user, &agent, &change(false, false, 0), 10)
        .await
        .unwrap()
        .unwrap();
    let insert =
        "INSERT INTO computer.agent_settings (user_id, agent_id) VALUES ($1::text, $2::text)";

    // Own tenant, but an agent owned by someone else.
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let r = sqlx::query(insert)
        .bind(&user)
        .bind(&foreign)
        .execute(&mut *tx)
        .await;
    assert!(refused(&r), "{r:?}");
    tx.rollback().await.unwrap();

    // Another tenant's user_id (with their own agent) under this tenant's GUC.
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let r = sqlx::query(insert)
        .bind(&other)
        .bind(&foreign)
        .execute(&mut *tx)
        .await;
    assert!(refused(&r), "{r:?}");
    tx.rollback().await.unwrap();

    // Updating an own row to another user, or to an unowned agent.
    for sql in [
        "UPDATE computer.agent_settings SET user_id = $2::text WHERE agent_id = $1::text",
        "UPDATE computer.agent_settings SET agent_id = $2::text WHERE agent_id = $1::text",
    ] {
        let target = if sql.contains("SET user_id") {
            &other
        } else {
            &foreign
        };
        let mut tx = scoped(&e.admin, "computer_service", &user).await;
        let r = sqlx::query(sql)
            .bind(&agent)
            .bind(target)
            .execute(&mut *tx)
            .await;
        assert!(refused(&r), "{sql}: {r:?}");
        tx.rollback().await.unwrap();
    }

    // Another tenant's row cannot be updated at all (invisible: zero rows).
    let mut tx = scoped(&e.admin, "computer_service", &other).await;
    let r =
        sqlx::query("UPDATE computer.agent_settings SET isolated = true WHERE agent_id = $1::text")
            .bind(&agent)
            .execute(&mut *tx)
            .await
            .unwrap();
    assert_eq!(r.rows_affected(), 0);
    tx.rollback().await.unwrap();

    assert_eq!(
        e.store.get(&user, &agent).await.unwrap().version,
        1,
        "the row is untouched"
    );
    assert_eq!(
        e.store.get(&other, &foreign).await.unwrap(),
        Settings::DEFAULT
    );
}

#[tokio::test]
async fn settings_rows_are_invisible_across_tenants_to_every_reading_role() {
    let Some(e) = env().await else { return };
    let (u, u_agent) = seed(&e.admin).await;
    let (v, v_agent) = seed(&e.admin).await;
    e.store
        .save(&u, &u_agent, &change(true, true, 0), 10)
        .await
        .unwrap()
        .unwrap();
    e.store
        .save(&v, &v_agent, &change(false, true, 0), 10)
        .await
        .unwrap()
        .unwrap();

    for role in [
        "computer_service",
        "platform_api_reader",
        "platform_api_computer",
    ] {
        // The owner sees exactly their own row.
        let mut tx = scoped(&e.admin, role, &u).await;
        let own: Vec<(String,)> = sqlx::query_as(
            "SELECT agent_id::text FROM computer.agent_settings \
             WHERE agent_id IN ($1::text, $2::text)",
        )
        .bind(&u_agent)
        .bind(&v_agent)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert_eq!(own, vec![(u_agent.clone(),)], "{role} as U");
        tx.rollback().await.unwrap();

        // V sees U's row neither by agent nor by user, and only their own by agent.
        let mut tx = scoped(&e.admin, role, &v).await;
        let by_agent: Vec<(String,)> = sqlx::query_as(
            "SELECT agent_id::text FROM computer.agent_settings WHERE agent_id = $1::text",
        )
        .bind(&u_agent)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        let by_user: Vec<(String,)> = sqlx::query_as(
            "SELECT agent_id::text FROM computer.agent_settings WHERE user_id = $1::text",
        )
        .bind(&u)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        let (all,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM computer.agent_settings WHERE agent_id IN ($1::text, $2::text)",
        )
        .bind(&u_agent)
        .bind(&v_agent)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert!(by_agent.is_empty(), "{role} as V by agent");
        assert!(by_user.is_empty(), "{role} as V by user");
        assert_eq!(all, 1, "{role} as V sees only their own row");
        tx.rollback().await.unwrap();

        // Without any tenant GUC nothing is visible.
        let mut tx = e.admin.begin().await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!("SET LOCAL ROLE {role}")))
            .execute(&mut *tx)
            .await
            .unwrap();
        let (none,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM computer.agent_settings WHERE agent_id = $1::text",
        )
        .bind(&u_agent)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(none, 0, "{role} without a tenant");
        tx.rollback().await.unwrap();
    }

    // Through the store, V reads defaults for U's agent.
    assert_eq!(e.store.get(&v, &u_agent).await.unwrap(), Settings::DEFAULT);
}

#[tokio::test]
async fn a_nonexistent_agent_is_refused_without_row_or_event() {
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let ghost = ulid();
    let err = e
        .store
        .save(&user, &ghost, &change(true, false, 0), 10)
        .await
        .unwrap_err();
    assert_eq!(err, StoreError::AgentNotOwned);
    let status = e
        .lifecycle
        .update_settings(&user, &ghost, &change(true, false, 0))
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);
    assert_eq!(e.store.get(&user, &ghost).await.unwrap(), Settings::DEFAULT);
    assert_eq!(audit(&e.admin, &user, &ghost).await.len(), 0);
}

#[tokio::test]
async fn parallel_saves_with_one_expected_version_have_a_single_winner() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let mut tasks = Vec::new();
    for i in 0..6 {
        let (store, user, agent) = (e.store.clone(), user.clone(), agent.clone());
        tasks.push(tokio::spawn(async move {
            store
                .save(&user, &agent, &change(i % 2 == 0, i % 3 == 0, 0), 10)
                .await
        }));
    }
    let mut winners = 0;
    let mut conflicts = 0;
    for t in tasks {
        match t.await.unwrap().unwrap() {
            Some(s) => {
                assert_eq!(s.version, 1);
                winners += 1;
            }
            None => conflicts += 1,
        }
    }
    assert_eq!((winners, conflicts), (1, 5));
    assert_eq!(e.store.get(&user, &agent).await.unwrap().version, 1);
    assert_eq!(audit(&e.admin, &user, &agent).await.len(), 1);

    // The same race on an update from version 1.
    let mut tasks = Vec::new();
    for i in 0..6 {
        let (store, user, agent) = (e.store.clone(), user.clone(), agent.clone());
        tasks.push(tokio::spawn(async move {
            store
                .save(&user, &agent, &change(i % 2 == 0, true, 1), 11)
                .await
        }));
    }
    let mut winners = 0;
    for t in tasks {
        if t.await.unwrap().unwrap().is_some() {
            winners += 1;
        }
    }
    assert_eq!(winners, 1);
    assert_eq!(e.store.get(&user, &agent).await.unwrap().version, 2);
    assert_eq!(audit(&e.admin, &user, &agent).await.len(), 2);
}

#[tokio::test]
async fn sequential_saves_chain_versions_with_one_event_each() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let n: i32 = 5;
    for expected in 0..n {
        let saved = e
            .store
            .save(
                &user,
                &agent,
                &change(expected % 2 == 0, true, expected),
                10,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.version, expected + 1);
    }
    let versions: Vec<_> = audit(&e.admin, &user, &agent)
        .await
        .iter()
        .map(|r| r.3["version"].as_i64().unwrap())
        .collect();
    assert_eq!(versions, [1, 2, 3, 4, 5]);
}

// ---------------------------------------------------------------------------------------------
// Placement through Lifecycle with the real PgStore as VM store and settings source.

#[tokio::test]
async fn default_agents_share_one_vm_and_isolation_moves_only_the_flipped_agent() {
    let Some(e) = env().await else { return };
    let (u, a1) = seed(&e.admin).await;
    let a2 = extra_agent(&e.admin, &u).await;

    let ensure = |agent: String| {
        let (lifecycle, user) = (e.lifecycle.clone(), u.clone());
        async move {
            let place = lifecycle.place(&user, &agent).await.unwrap();
            let key = place.key.clone();
            (key, lifecycle.ensure_running(&place.key).await.unwrap())
        }
    };

    let (k1, vm1) = ensure(a1.clone()).await;
    let (k2, vm2) = ensure(a2.clone()).await;
    assert_eq!(k1, shared(&u));
    assert_eq!(k2, shared(&u));
    assert_eq!(vm1.id, vm2.id, "default agents share one VM");
    assert_eq!(vm1.kind, VmKind::Shared);
    assert_eq!(e.driver.count("start"), 1, "the driver started one VM");

    // A2 goes isolated: its own VM; A1 stays on the shared one.
    e.lifecycle
        .update_settings(&u, &a2, &change(true, false, 0))
        .await
        .unwrap();
    let (k2, iso) = ensure(a2.clone()).await;
    assert_eq!(k2, isolated(&u, &a2));
    assert_ne!(iso.id, vm1.id);
    assert_eq!(
        (iso.kind, iso.agent_id.as_deref()),
        (VmKind::Isolated, Some(a2.as_str()))
    );
    let (k1, still) = ensure(a1.clone()).await;
    assert_eq!(k1, shared(&u));
    assert_eq!(still.id, vm1.id);
    assert_eq!(e.driver.count("start"), 2);

    // Back to non-isolated: A2 returns to the user's shared VM.
    e.lifecycle
        .update_settings(&u, &a2, &change(false, false, 1))
        .await
        .unwrap();
    let (k2, back) = ensure(a2.clone()).await;
    assert_eq!(k2, shared(&u));
    assert_eq!(back.id, vm1.id);
    assert_eq!(e.driver.count("start"), 2, "no new VM for the flip back");
    let _ = &e.clock;
}

#[tokio::test]
async fn another_users_agents_never_resolve_to_this_users_vms() {
    let Some(e) = env().await else { return };
    let (u, ua) = seed(&e.admin).await;
    let (v, va) = seed(&e.admin).await;
    e.lifecycle
        .update_settings(&u, &ua, &change(true, false, 0))
        .await
        .unwrap();

    let u_shared = e.lifecycle.ensure_running(&shared(&u)).await.unwrap();
    let u_iso = e
        .lifecycle
        .ensure_running(&isolated(&u, &ua))
        .await
        .unwrap();
    let place = e.lifecycle.place(&v, &va).await.unwrap();
    assert_eq!(place.key, shared(&v));
    let v_shared = e.lifecycle.ensure_running(&place.key).await.unwrap();

    assert_eq!(v_shared.user_id, v);
    assert_ne!(v_shared.id, u_shared.id);
    assert_ne!(v_shared.id, u_iso.id);
    // V cannot even read U's VMs, and cannot raise an isolated VM for U's agent.
    assert!(vm_by_id(&e.store, &v, &u_shared.id).await.is_none());
    assert!(vm_by_id(&e.store, &v, &u_iso.id).await.is_none());
    assert!(e
        .lifecycle
        .ensure_running(&isolated(&v, &ua))
        .await
        .is_err());
    // V's view of U's agent settings is the default, so it places on V's own shared VM.
    let sneaky = e.lifecycle.place(&v, &ua).await.unwrap();
    assert_eq!(sneaky.key, shared(&v));
}

/// A settings source that always fails.
struct BrokenSettings;

#[async_trait]
impl SettingsStore for BrokenSettings {
    async fn get(&self, _: &str, _: &str) -> Result<Settings, StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }

    async fn save(
        &self,
        _: &str,
        _: &str,
        _: &Change,
        _: i64,
    ) -> Result<Option<Settings>, StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }

    async fn set_size_failure(
        &self,
        _: &str,
        _: &str,
        _: Option<computer_runtime::size::SizeFailure>,
    ) -> Result<(), StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }

    async fn shared_root_agents(&self, _: &str) -> Result<Vec<String>, StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }
}

#[tokio::test]
async fn a_failing_settings_source_fails_closed_and_starts_no_vm() {
    let Some(e) = env().await else { return };
    let (u, agent) = seed(&e.admin).await;
    let driver = Arc::new(FakeDriver::new());
    let lifecycle = Lifecycle::new(
        Arc::new(e.store.clone()),
        driver.clone(),
        e.clock.clone(),
        IMAGE.into(),
    )
    .with_settings(Arc::new(BrokenSettings));

    // EnsureRunning: place, then ensure_running on the resolved key.
    let ensure = lifecycle.place(&u, &agent).await;
    assert_eq!(ensure.unwrap_err().code(), Code::Internal);
    // GetStatus: place, then status on the resolved key.
    let status = lifecycle.place(&u, &agent).await;
    assert_eq!(status.unwrap_err().code(), Code::Internal);
    // An isolated key reads the settings itself (shared_enabled) and fails too.
    assert!(lifecycle
        .ensure_running(&isolated(&u, &agent))
        .await
        .is_err());
    assert!(lifecycle.settings(&u, &agent).await.is_err());

    assert!(
        driver.calls().is_empty(),
        "no VM started: {:?}",
        driver.calls()
    );
    assert!(
        vm_by_key(&e.store, &shared(&u)).await.is_none(),
        "no shared fallback VM row"
    );
    assert!(vm_by_key(&e.store, &isolated(&u, &agent)).await.is_none());
}
