//! Shared fixtures for the integration tests.
#![allow(dead_code)]

use std::sync::Arc;

use computer_runtime::clock::FakeClock;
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
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let driver = Arc::new(FakeDriver::new());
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

/// A transaction on `pool` as `role` (`SET LOCAL ROLE`) with `app.user_id` set to `user`, so
/// grants and row-level security apply exactly as for the service that owns `role`. The plain
/// `DATABASE_URL` login sees and writes no tenant rows under CI's non-superuser setup, so
/// fixtures and assertions go through the role that reads or writes the table in production.
pub async fn scoped(
    pool: &sqlx::PgPool,
    role: &str,
    user: &str,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(&format!("SET LOCAL ROLE {role}"))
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
