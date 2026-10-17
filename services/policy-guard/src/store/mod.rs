//! Postgres access (sqlx). Every tenant-scoped statement runs in a transaction that
//! first sets `app.user_id`, because the tables use FORCED row-level security.

mod approvals;
mod control;
mod decisions;
mod rules;

use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};

pub use approvals::{
    consume_approval, decide_approval, insert_approval, insert_token, mark_expired,
    pending_channel_codes_in, AgentApprovalRow, ApprovalDetail, ApprovalRow, ChannelCodeRow,
    NewApproval, NewToken,
};
pub use decisions::{
    insert_decision, insert_event, latest_decision_in, lock_request, DecisionRow, NewDecision,
};
pub use rules::{insert_rule_from_approval, NewRule};

/// An open transaction scoped to one user.
pub type Tx = sqlx::Transaction<'static, sqlx::Postgres>;

/// Maximum pool connections.
const MAX_CONNECTIONS: u32 = 8;
/// Postgres `unique_violation` SQLSTATE.
const UNIQUE_VIOLATION: &str = "23505";

/// True when `e` is a unique-constraint violation.
#[must_use]
pub fn is_unique_violation(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .is_some_and(|c| c == UNIQUE_VIOLATION)
}

/// The guard's own lookup of a task.
#[derive(Debug, Clone)]
pub struct TaskPrincipal {
    /// Owning user.
    pub user_id: String,
    /// Owning agent.
    pub owner_agent_id: Option<String>,
    /// Task mode (`normal` / `proactive`).
    pub mode: String,
    /// Pinned definition version.
    pub definition_version: Option<i32>,
}

/// Handle to the guard's database.
#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

impl Store {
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
    pub async fn begin(&self, user_id: &str) -> Result<Tx, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    /// Resolves a task through the `SECURITY DEFINER` function; `None` if unknown.
    pub async fn task_principal(
        &self,
        task_id: &str,
    ) -> Result<Option<TaskPrincipal>, sqlx::Error> {
        let row = sqlx::query(
            "SELECT user_id::text AS user_id, owner_agent_id::text AS owner, mode, \
             definition_version FROM policy.task_principal(($1::text)::public.ulid)",
        )
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|r| {
            Ok(TaskPrincipal {
                user_id: r.try_get("user_id")?,
                owner_agent_id: r.try_get("owner")?,
                mode: r.try_get::<Option<String>, _>("mode")?.unwrap_or_default(),
                definition_version: r.try_get("definition_version")?,
            })
        })
        .transpose()
    }
}
