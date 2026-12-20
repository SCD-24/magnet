use std::sync::Arc;

use computer_runtime::clock::FakeClock;
use computer_runtime::driver::{FakeDriver, VmDriver};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use sqlx::postgres::{PgPool, PgPoolOptions};
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use super::{scoped, TokioClock, IMAGE, T0};

static IDLE_SWEEP: RwLock<()> = RwLock::const_new(());

pub async fn vms_undisturbed() -> RwLockReadGuard<'static, ()> {
    IDLE_SWEEP.read().await
}

pub async fn sweeping_all_vms() -> RwLockWriteGuard<'static, ()> {
    IDLE_SWEEP.write().await
}

pub fn ulid() -> String {
    ulid::Ulid::generate().to_string()
}

pub struct Env {
    pub admin: PgPool,
    pub store: PgStore,
    pub lifecycle: Arc<Lifecycle>,
    pub driver: Arc<FakeDriver>,
    pub clock: Arc<FakeClock>,
}

pub async fn env() -> Option<Env> {
    env_with(|d| -> Arc<dyn VmDriver> { d }).await
}

pub async fn env_with(wrap: impl FnOnce(Arc<FakeDriver>) -> Arc<dyn VmDriver>) -> Option<Env> {
    let (admin, store) = connect().await?;
    let driver = Arc::new(FakeDriver::new());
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

pub struct TimedEnv {
    pub admin: PgPool,
    pub lifecycle: Arc<Lifecycle>,
    pub driver: Arc<FakeDriver>,
    pub clock: Arc<TokioClock>,
}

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

pub async fn assert_test_db(pool: &PgPool) {
    let (db,): (String,) = sqlx::query_as("SELECT current_database()")
        .fetch_one(pool)
        .await
        .expect("could not ask the server for its database name");
    service_kit::test_db::assert_test_database(&db);
}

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
