//! Fixtures for the Postgres integration tests (skipped without `DATABASE_URL`, which CI sets).

use std::sync::Arc;

use computer_runtime::clock::FakeClock;
use computer_runtime::driver::{FakeDriver, VmDriver};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use sqlx::postgres::{PgPool, PgPoolOptions};
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use super::{scoped, TokioClock, IMAGE, T0};

/// `Lifecycle::idle_tick` sweeps every VM in the database, so a sweeping test's advanced clock
/// would pause VMs that other tests just started. Sweeping tests take this exclusively; all
/// other tests hold it shared, so they still run in parallel with each other. It only
/// serialises tests within the `pg` binary only, so every test that calls `idle_tick` lives
/// there (other binaries create VMs but never sweep).
static IDLE_SWEEP: RwLock<()> = RwLock::const_new(());

/// Shared hold for tests whose VMs must not be swept by a sweeping test.
pub async fn vms_undisturbed() -> RwLockReadGuard<'static, ()> {
    IDLE_SWEEP.read().await
}

/// Exclusive hold for a test that runs `idle_tick` over the whole database.
pub async fn sweeping_all_vms() -> RwLockWriteGuard<'static, ()> {
    IDLE_SWEEP.write().await
}

/// A fresh ULID string, for ids of seeded users, agents and VMs.
pub fn ulid() -> String {
    ulid::Ulid::generate().to_string()
}

/// A connected test environment: `admin` for seeding and inspection, `lifecycle` over a
/// `PgStore` as `computer_service` (also `store`, for calling it directly), with its fake
/// `driver` and `clock`.
pub struct Env {
    pub admin: PgPool,
    pub store: PgStore,
    pub lifecycle: Arc<Lifecycle>,
    pub driver: Arc<FakeDriver>,
    pub clock: Arc<FakeClock>,
}

/// Connects the store as `computer_service` (so row-level security applies) and a plain pool
/// for seeding and inspection; `None` when `DATABASE_URL` is unset.
/// Panics instead when `REQUIRE_INTEGRATION_SERVICES=1`, so CI never skips silently.
pub async fn env() -> Option<Env> {
    env_with(|d| -> Arc<dyn VmDriver> { d }).await
}

/// Like `env`, but the lifecycle drives `wrap(fake)`; `Env::driver` stays the inner fake so
/// recorded calls remain observable.
pub async fn env_with(wrap: impl FnOnce(Arc<FakeDriver>) -> Arc<dyn VmDriver>) -> Option<Env> {
    let (admin, store) = connect().await?;
    let driver = Arc::new(FakeDriver::new());
    // Real wall-clock base, so VMs left by other runs look idle to this run only once they are
    // older than the idle timeout; tests that sweep must expect the sweep to drive them too.
    let clock = Arc::new(FakeClock::new(wall_now().max(T0)));
    let lifecycle = Arc::new(
        Lifecycle::new(
            Arc::new(store.clone()),
            wrap(driver.clone()),
            clock.clone(),
            IMAGE.into(),
        )
        .with_settings(Arc::new(store.clone()))
        .with_actions(Arc::new(store.clone()))
        .with_locks(Arc::new(store.clone()))
        .with_programs(Arc::new(store.clone()))
        .with_vm_programs(Arc::new(store.clone())),
    );
    Some(Env {
        admin,
        store,
        lifecycle,
        driver,
        clock,
    })
}

/// Like [`Env`], but the clock follows real time, so lease renewals (which tick on tokio time)
/// and claim deadlines agree.
pub struct TimedEnv {
    pub admin: PgPool,
    pub lifecycle: Arc<Lifecycle>,
    pub driver: Arc<FakeDriver>,
    pub clock: Arc<TokioClock>,
}

/// A [`TimedEnv`] whose claims live `claim_timeout` seconds; `None` when `DATABASE_URL` is unset.
pub async fn timed_env(claim_timeout: i64) -> Option<TimedEnv> {
    let (admin, store) = connect().await?;
    let driver = Arc::new(FakeDriver::new());
    let clock = Arc::new(TokioClock::new(wall_now()));
    let lifecycle = Arc::new(
        Lifecycle::new(
            Arc::new(store.clone()),
            driver.clone(),
            clock.clone(),
            IMAGE.into(),
        )
        .with_settings(Arc::new(store))
        .with_claim_timeout(claim_timeout),
    );
    Some(TimedEnv {
        admin,
        lifecycle,
        driver,
        clock,
    })
}

fn wall_now() -> i64 {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs(),
    )
    .unwrap()
}

/// Asks the server which database `pool` is connected to and panics unless it is a `_test` one.
/// Call it right after creating a pool from `DATABASE_URL`, before any other query.
pub async fn assert_test_db(pool: &PgPool) {
    let (db,): (String,) = sqlx::query_as("SELECT current_database()")
        .fetch_one(pool)
        .await
        .expect("could not ask the server for its database name");
    service_kit::test_db::assert_test_database(&db);
}

/// A plain pool for seeding and inspection, and a store as `computer_service` (so row-level
/// security applies); `None` when `DATABASE_URL` is unset.
async fn connect() -> Option<(PgPool, PgStore)> {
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
    assert_test_db(&admin).await;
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
    assert_test_db(&service).await;
    Some((admin, PgStore::from_pool(service)))
}

/// Seeds a user owning one agent; returns `(user, agent)`.
pub async fn seed(pool: &PgPool) -> (String, String) {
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
pub async fn read_events<T>(pool: &PgPool, user: &str, sql: &'static str, arg: &str) -> Vec<T>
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
