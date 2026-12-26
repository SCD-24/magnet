#![allow(dead_code)]

pub mod actions;
pub mod driver_contract;
pub mod grpc;
pub mod keep_awake;
pub mod pg;
pub mod pki;
pub mod wake;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use computer_runtime::clock::{Clock, FakeClock};
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmKind;
use computer_runtime::memory::MemStore;
use computer_runtime::store::VmKey;

pub const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
pub const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
pub const IMAGE: &str = "img-1";
pub const T0: i64 = 1_000_000;

pub fn shared(user: &str) -> VmKey {
    VmKey {
        user_id: user.into(),
        kind: VmKind::Shared,
        agent_id: None,
    }
}

pub fn isolated(user: &str, agent: &str) -> VmKey {
    VmKey {
        user_id: user.into(),
        kind: VmKind::Isolated,
        agent_id: Some(agent.into()),
    }
}

pub struct Fixture {
    pub store: Arc<MemStore>,
    pub driver: Arc<FakeDriver>,
    pub clock: Arc<FakeClock>,
    pub lifecycle: Arc<Lifecycle>,
}

impl Fixture {
    pub fn new() -> Self {
        Self::with_driver(FakeDriver::new())
    }

    pub fn strict() -> Self {
        Self::with_driver(FakeDriver::strict())
    }

    fn with_driver(driver: FakeDriver) -> Self {
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let driver = Arc::new(driver);
        let clock = Arc::new(FakeClock::new(T0));
        let lifecycle = Arc::new(
            Lifecycle::new(store.clone(), driver.clone(), clock.clone(), IMAGE.into())
                .with_settings(store.clone()),
        );
        Self {
            store,
            driver,
            clock,
            lifecycle,
        }
    }
}

pub struct TokioClock {
    base: i64,
    start: tokio::time::Instant,
    offset: AtomicI64,
}

impl TokioClock {
    pub fn new(base: i64) -> Self {
        Self {
            base,
            start: tokio::time::Instant::now(),
            offset: AtomicI64::new(0),
        }
    }

    pub fn advance(&self, secs: i64) {
        self.offset.fetch_add(secs, Ordering::SeqCst);
    }
}

impl Clock for TokioClock {
    fn now_secs(&self) -> i64 {
        let elapsed = i64::try_from(self.start.elapsed().as_secs()).unwrap_or(i64::MAX);
        self.base + self.offset.load(Ordering::SeqCst) + elapsed
    }
}

pub struct TimedFixture {
    pub store: Arc<MemStore>,
    pub driver: Arc<FakeDriver>,
    pub clock: Arc<TokioClock>,
    pub lifecycle: Arc<Lifecycle>,
}

impl TimedFixture {
    pub fn new() -> Self {
        Self::with_claim_timeout(computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS)
    }

    pub fn with_claim_timeout(secs: i64) -> Self {
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let driver = Arc::new(FakeDriver::new());
        let clock = Arc::new(TokioClock::new(T0));
        let lifecycle = Arc::new(
            Lifecycle::new(store.clone(), driver.clone(), clock.clone(), IMAGE.into())
                .with_settings(store.clone())
                .with_claim_timeout(secs),
        );
        Self {
            store,
            driver,
            clock,
            lifecycle,
        }
    }
}

pub async fn scoped(
    pool: &sqlx::PgPool,
    role: &'static str,
    user: &str,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("SET LOCAL ROLE {role}")))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}
