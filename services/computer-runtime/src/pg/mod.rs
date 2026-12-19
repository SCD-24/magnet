//! Postgres stores (sqlx). Every tenant-scoped statement runs in a transaction that first
//! sets `app.user_id`, because the `computer.*` tables use FORCED row-level security.

use sqlx::postgres::{PgPool, PgPoolOptions};

use crate::store::StoreError;

mod actions;
mod boot;
mod control;
mod delete;
mod files;
mod home_disk;
mod keep_awake;
mod packages;
mod programs;
mod rows;
mod scratch;
mod settings;
mod shared;
mod sweep;
mod vm;
mod vm_programs;
mod wake;

pub use actions::DECISION_LOCK_SQL;

/// Maximum pool connections.
const MAX_CONNECTIONS: u32 = 8;
/// Postgres `insufficient_privilege` SQLSTATE, raised by a violated row-level-security check.
const INSUFFICIENT_PRIVILEGE: &str = "42501";
/// Postgres `unique_violation` SQLSTATE.
const UNIQUE_VIOLATION: &str = "23505";
/// Event type appended with every state change.
pub const EVENT_TYPE: &str = "computer.state_changed";
/// Event source.
pub const EVENT_SOURCE: &str = "computer-runtime";

type Tx = sqlx::Transaction<'static, sqlx::Postgres>;

/// Handle to the runtime's database.
#[derive(Clone)]
pub struct PgStore {
    pool: PgPool,
}

fn backend(e: &sqlx::Error) -> StoreError {
    StoreError::Backend(e.to_string())
}

fn code_of(e: &sqlx::Error) -> Option<String> {
    e.as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .map(|c| c.to_string())
}

impl PgStore {
    /// Connects to `url`.
    pub async fn connect(url: &str) -> Result<Self, sqlx::Error> {
        let pool = PgPoolOptions::new()
            .max_connections(MAX_CONNECTIONS)
            .connect(url)
            .await?;
        Ok(Self { pool })
    }

    /// Wraps an existing pool.
    #[must_use]
    pub fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Begins a transaction with `app.user_id` set for row-level security.
    async fn begin(&self, user_id: &str) -> Result<Tx, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }
}
