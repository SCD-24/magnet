//! Shared fixtures for the integration tests.
#![allow(dead_code)]

pub mod actions;
pub mod driver_contract;
pub mod grpc;
pub mod keep_awake;
pub mod pg;
pub mod wake;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use computer_runtime::clock::{Clock, FakeClock};
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmKind;
use computer_runtime::memory::MemStore;
use computer_runtime::store::VmKey;

/// A user id.
pub const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
/// An agent owned by `USER`.
pub const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
/// Image used by the tests.
pub const IMAGE: &str = "img-1";
/// Start of the fake clock.
pub const T0: i64 = 1_000_000;

/// The shared-VM key of `user`.
pub fn shared(user: &str) -> VmKey {
    VmKey {
        user_id: user.into(),
        kind: VmKind::Shared,
        agent_id: None,
    }
}

/// The isolated-VM key of `agent`.
pub fn isolated(user: &str, agent: &str) -> VmKey {
    VmKey {
        user_id: user.into(),
        kind: VmKind::Isolated,
        agent_id: Some(agent.into()),
    }
}

/// A lifecycle over in-memory fakes.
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

    /// A fixture over [`FakeDriver::strict`]: calls whose precondition is not met fail.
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

/// A clock that follows tokio time (paused or real) from `base`, plus whatever `advance` adds.
/// Lease renewals tick on tokio time, so tests of leases need claim deadlines on the same clock.
pub struct TokioClock {
    base: i64,
    start: tokio::time::Instant,
    offset: AtomicI64,
}

impl TokioClock {
    /// A clock reading `base` now. Must be created inside the runtime under test.
    pub fn new(base: i64) -> Self {
        Self {
            base,
            start: tokio::time::Instant::now(),
            offset: AtomicI64::new(0),
        }
    }

    /// Jumps the clock forward by `secs` without moving tokio time (a holder that stops
    /// renewing, as a hung one would).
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

/// A lifecycle over in-memory fakes whose clock follows tokio time.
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

    /// A fixture whose claims live `secs` seconds.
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

/// A transaction on `pool` as `role` (`SET LOCAL ROLE`) with `app.user_id` set to `user`, so
/// grants and row-level security apply exactly as for the service that owns `role`. The plain
/// `DATABASE_URL` login sees and writes no tenant rows under CI's non-superuser setup, so
/// fixtures and assertions go through the role that reads or writes the table in production.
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
