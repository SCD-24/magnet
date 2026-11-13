//! `LockStore` over `computer.control_lock`.

use async_trait::async_trait;
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::control::{ControlState, LockRow, LockStore, Next, EVENT_TYPE as CONTROL_EVENT_TYPE};
use crate::store::StoreError;

use super::{backend, code_of, PgStore, Tx, EVENT_SOURCE, INSUFFICIENT_PRIVILEGE};

const CONTROL_COLUMNS: &str = "user_id::text AS user_id, agent_id::text AS agent_id, state, \
     version, extract(epoch FROM expires_at)::bigint AS expires_at, warned";

fn lock_of(r: &PgRow) -> Result<LockRow, sqlx::Error> {
    let state: String = r.try_get("state")?;
    Ok(LockRow {
        user_id: r.try_get("user_id")?,
        agent_id: r.try_get("agent_id")?,
        state: ControlState::parse(&state).ok_or_else(|| {
            sqlx::Error::Decode(format!("unknown control state {state:?}").into())
        })?,
        version: r.try_get("version")?,
        expires_at: r.try_get("expires_at")?,
        warned: r.try_get("warned")?,
    })
}

/// Appends one `computer.control_changed` event inside `tx`.
async fn insert_control_event(
    tx: &mut Tx,
    row: &LockRow,
    from: ControlState,
    reason: &str,
    now: i64,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "agent_id": row.agent_id,
        "from": from.as_str(),
        "to": row.state.as_str(),
        "holder": row.holder(),
        "version": row.version,
        "expires_at": row.expires_at,
        "reason": reason,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(&row.agent_id)
    .bind(CONTROL_EVENT_TYPE)
    .bind(payload)
    .bind(now)
    .bind(&row.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

impl PgStore {
    /// Deletes the control lock row of `agent_id`, without an event: the agent is gone.
    /// `false` when there was none.
    pub(super) async fn delete_lock_row(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<bool, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let deleted = sqlx::query(
            "DELETE FROM computer.control_lock WHERE user_id = $1::text AND agent_id = $2::text",
        )
        .bind(user_id)
        .bind(agent_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?
        .rows_affected();
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(deleted > 0)
    }
}

#[async_trait]
impl LockStore for PgStore {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<LockRow, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {CONTROL_COLUMNS} FROM computer.control_lock \
             WHERE user_id = $1::text AND agent_id = $2::text"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        match row {
            Some(r) => lock_of(&r).map_err(|e| backend(&e)),
            None => Ok(LockRow::initial(user_id, agent_id)),
        }
    }

    async fn transition(
        &self,
        row: &LockRow,
        next: &Next,
        now: i64,
    ) -> Result<Option<LockRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let holder = if next.state.blocks_agent() {
            &row.user_id
        } else {
            &row.agent_id
        };
        // Version 0 means no row yet: insert (a concurrent first writer wins the conflict);
        // otherwise compare-and-set on the version.
        let sql = if row.version == 0 {
            format!(
                "INSERT INTO computer.control_lock (user_id, agent_id, state, holder, version, \
                 expires_at, updated_at) VALUES ($1::text, $2::text, $3, $4::text, 1, \
                 to_timestamp($5::bigint), to_timestamp($6::bigint)) \
                 ON CONFLICT DO NOTHING RETURNING {CONTROL_COLUMNS}"
            )
        } else {
            format!(
                "UPDATE computer.control_lock SET state = $3, holder = $4::text, \
                 version = version + 1, expires_at = to_timestamp($5::bigint), warned = false, \
                 updated_at = to_timestamp($6::bigint) \
                 WHERE user_id = $1::text AND agent_id = $2::text AND version = $7 \
                 RETURNING {CONTROL_COLUMNS}"
            )
        };
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.user_id)
            .bind(&row.agent_id)
            .bind(next.state.as_str())
            .bind(holder)
            .bind(next.expires_at)
            .bind(now)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| {
                // The tenant policy only admits locks of agents the user owns.
                if code_of(&e).as_deref() == Some(INSUFFICIENT_PRIVILEGE) {
                    StoreError::AgentNotOwned
                } else {
                    backend(&e)
                }
            })?;
        let Some(r) = updated else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let new_row = lock_of(&r).map_err(|e| backend(&e))?;
        insert_control_event(&mut tx, &new_row, row.state, next.reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(new_row))
    }

    async fn extend(&self, row: &LockRow, expires_at: i64) -> Result<(), StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.control_lock SET expires_at = to_timestamp($3::bigint), \
             warned = false WHERE user_id = $1::text AND agent_id = $2::text \
             AND version = $4 AND state = 'user'",
        )
        .bind(&row.user_id)
        .bind(&row.agent_id)
        .bind(expires_at)
        .bind(row.version)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn warn(&self, row: &LockRow, now: i64) -> Result<Option<LockRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.control_lock SET warned = true \
             WHERE user_id = $1::text AND agent_id = $2::text AND version = $3 \
             AND state = 'user' AND NOT warned RETURNING {CONTROL_COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.user_id)
            .bind(&row.agent_id)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        let Some(r) = updated else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let new_row = lock_of(&r).map_err(|e| backend(&e))?;
        insert_control_event(&mut tx, &new_row, row.state, "idle_warning", now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(new_row))
    }

    async fn list_due(
        &self,
        now: i64,
        warn_ahead: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, StoreError> {
        // Cross-tenant by design: the SECURITY DEFINER function is the only way to see rows
        // before any `app.user_id` is known.
        let rows = sqlx::query(
            "SELECT user_id::text AS user_id, agent_id::text AS agent_id \
             FROM computer.list_due_locks(to_timestamp($1::bigint), $2::bigint::int, \
             $3::bigint::int)",
        )
        .bind(now)
        .bind(warn_ahead)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(|r| Ok((r.try_get("user_id")?, r.try_get("agent_id")?)))
            .collect::<Result<_, sqlx::Error>>()
            .map_err(|e| backend(&e))
    }
}
