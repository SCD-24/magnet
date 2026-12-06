//! Shared-file RPC logic against a real database (skipped without `DATABASE_URL`, which CI
//! sets): row-level security, optimistic versions, the per-user quota under concurrency, the
//! change feed and the untrusted audit events.
#[path = "../common/mod.rs"]
mod common;

mod agent_delete;
mod backfill;
mod changes;
mod sweep;
mod uploads;
mod writes;

use std::sync::Arc;

use async_trait::async_trait;
use common::{isolated, scoped, shared, IMAGE, T0};
use computer_runtime::clock::FakeClock;
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use computer_runtime::shared::{Caller, ObjectStore, SharedError, SharedFiles, SyncWriteScope};
use sqlx::postgres::{PgPool, PgPoolOptions};

fn ulid() -> String {
    ulid::Ulid::generate().to_string()
}

fn sha(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

/// Every object exists with the size the test declares for it.
struct Present(i64);

#[async_trait]
impl ObjectStore for Present {
    fn put_url(&self, key: &str, sha256: &str, size: i64, _: i64) -> Result<String, String> {
        Ok(format!("put:{key}:{sha256}:{size}"))
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        format!("get:{key}")
    }
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(Some(self.0))
    }
}

struct Env {
    admin: PgPool,
    lifecycle: Arc<Lifecycle>,
    store: Arc<PgStore>,
    clock: Arc<FakeClock>,
}

/// `None` when `DATABASE_URL` is unset; panics instead under `REQUIRE_INTEGRATION_SERVICES=1`.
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
    let clock = Arc::new(FakeClock::new(T0));
    let store = Arc::new(PgStore::from_pool(service));
    let lifecycle = Arc::new(Lifecycle::new(
        store.clone(),
        Arc::new(FakeDriver::new()),
        clock.clone(),
        IMAGE.into(),
    ));
    Some(Env {
        admin,
        lifecycle,
        store,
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
        .bind(format!("sf-{user}"))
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

/// A user with a running shared VM hosting the agent's desktop.
async fn caller(e: &Env) -> Caller {
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.lifecycle
        .ensure_desktop(&shared(&user), &agent)
        .await
        .unwrap();
    Caller {
        user_id: user,
        vm_id: vm.id,
        agent_id: agent,
    }
}

fn service(e: &Env, size: i64, quota: i64) -> SharedFiles {
    SharedFiles::new(
        e.store.clone(),
        e.store.clone(),
        Some(Arc::new(Present(size))),
        e.clock.clone(),
        quota,
    )
}

/// `(type, trust, source, agent_id)` of the user's `shared_file.*` events, by type. Read as
/// `platform_api_reader` scoped to the user, so row-level security applies as for the product's
/// own readers (the plain login sees no event rows under CI's non-superuser `DATABASE_URL`).
async fn events(pool: &PgPool, user: &str) -> Vec<(String, String, String, Option<String>)> {
    let mut tx = scoped(pool, "platform_api_reader", user).await;
    let mut rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT type, trust, source, agent_id::text FROM event_log.event \
         WHERE user_id = $1::text AND type LIKE 'shared_file.%'",
    )
    .bind(user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows.sort();
    rows
}

/// `(path, deleted)` of each change after `cursor`.
async fn feed(svc: &SharedFiles, c: &Caller, cursor: &str) -> Vec<(String, bool)> {
    let page = svc.changes(c, cursor, 0).await.unwrap();
    page.files
        .into_iter()
        .map(|(ch, _)| (ch.file.path, ch.deleted))
        .collect()
}
