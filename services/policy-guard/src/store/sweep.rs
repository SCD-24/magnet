//! Retention sweep statements: expired execution tokens and room-chain scopes past retention
//! are deleted, approvals left pending past expiry become `expired`.
//!
//! Users are found across tenants through `policy.sweep_users` (ids only); every delete and
//! update runs in a transaction scoped to one user, so `tenant_isolation` still governs writes.

use std::time::Duration;

use sqlx::Row;

use super::{Store, Tx};

/// Rows one sweep changed, per kind.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SweepCounts {
    /// Execution tokens deleted.
    pub tokens: u64,
    /// Room-chain scopes deleted.
    pub room_chain: u64,
    /// Pending approvals moved to `expired`.
    pub approvals: u64,
}

impl SweepCounts {
    /// Adds `other` to these counts.
    pub fn add(&mut self, other: Self) {
        self.tokens += other.tokens;
        self.room_chain += other.room_chain;
        self.approvals += other.approvals;
    }
}

/// `n` as a SQL `LIMIT`; a bound beyond `i64::MAX` is no bound.
fn sql_limit(n: u64) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

impl Store {
    /// Users with something to sweep, across tenants (at most `limit`), via `policy.sweep_users`.
    /// Runs outside any tenant transaction, so it never sets `app.user_id`.
    pub async fn sweep_users(
        &self,
        retention: Duration,
        limit: i32,
    ) -> Result<Vec<String>, sqlx::Error> {
        let rows = sqlx::query("SELECT user_id::text AS user_id FROM policy.sweep_users($1, $2)")
            .bind(retention.as_secs_f64())
            .bind(limit)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(|r| r.try_get("user_id")).collect()
    }

    /// Sweeps `user_id`'s rows in one tenant transaction, changing at most `budget` rows per kind.
    pub async fn sweep_user(
        &self,
        user_id: &str,
        retention: Duration,
        budget: SweepCounts,
    ) -> Result<SweepCounts, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let done = SweepCounts {
            tokens: delete_tokens_in(&mut tx, retention, budget.tokens).await?,
            room_chain: delete_room_chain_in(&mut tx, retention, budget.room_chain).await?,
            approvals: expire_pending_in(&mut tx, budget.approvals).await?,
        };
        tx.commit().await?;
        Ok(done)
    }
}

/// Deletes up to `limit` execution tokens expired more than `retention` ago, inside `tx`.
async fn delete_tokens_in(
    tx: &mut Tx,
    retention: Duration,
    limit: u64,
) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(
        "DELETE FROM policy.execution_token WHERE jti IN (SELECT jti FROM policy.execution_token \
         WHERE expires_at < now() - make_interval(secs => $1) ORDER BY expires_at LIMIT $2)",
    )
    .bind(retention.as_secs_f64())
    .bind(sql_limit(limit))
    .execute(&mut **tx)
    .await?;
    Ok(done.rows_affected())
}

/// Deletes up to `limit` room-chain scopes expired more than `retention` ago, inside `tx`. The
/// latest scope of a chain is deleted only once every scope of that chain is past retention, so
/// a chain reads as having no scope exactly when it read as having only an expired one.
async fn delete_room_chain_in(
    tx: &mut Tx,
    retention: Duration,
    limit: u64,
) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(
        "DELETE FROM policy.room_chain_approval WHERE approval_id IN (SELECT approval_id \
         FROM policy.room_chain_approval WHERE expires_at < now() - make_interval(secs => $1) \
         ORDER BY expires_at LIMIT $2)",
    )
    .bind(retention.as_secs_f64())
    .bind(sql_limit(limit))
    .execute(&mut **tx)
    .await?;
    Ok(done.rows_affected())
}

/// Moves up to `limit` approvals still pending past expiry to `expired`, inside `tx`: the
/// batch form of [`super::mark_expired`], writing no event either.
async fn expire_pending_in(tx: &mut Tx, limit: u64) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(
        "UPDATE policy.approval SET status = 'expired' WHERE id IN (SELECT id FROM policy.approval \
         WHERE status = 'pending' AND expires_at <= now() ORDER BY expires_at LIMIT $1) \
         AND status = 'pending' AND expires_at <= now()",
    )
    .bind(sql_limit(limit))
    .execute(&mut **tx)
    .await?;
    Ok(done.rows_affected())
}
