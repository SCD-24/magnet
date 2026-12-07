//! `ScratchClearStore` over `computer.scratch_clear_pending` (migration 0318). Every statement runs
//! under the user's `app.user_id`, as the table's row-level security requires.

use async_trait::async_trait;
use sqlx::Row;

use crate::store::{ScratchClear, ScratchClearStore, StoreError};

use super::{backend, PgStore};

/// A clear already owed for the agent's task keeps its row (and its VM).
const QUEUE_SQL: &str = "INSERT INTO computer.scratch_clear_pending \
     (user_id, vm_id, agent_id, task_id) VALUES ($1::text, $2::text, $3::text, $4::text) \
     ON CONFLICT (agent_id, task_id) DO NOTHING";
const PENDING_SQL: &str = "SELECT user_id::text AS user_id, vm_id::text AS vm_id, \
     agent_id::text AS agent_id, task_id::text AS task_id \
     FROM computer.scratch_clear_pending WHERE user_id = $1::text AND vm_id = $2::text \
     ORDER BY created_at, agent_id, task_id LIMIT $3";
const REMOVE_SQL: &str = "DELETE FROM computer.scratch_clear_pending \
     WHERE user_id = $1::text AND agent_id = $2::text AND task_id = $3::text";

fn clear_of(row: &sqlx::postgres::PgRow) -> Result<ScratchClear, sqlx::Error> {
    Ok(ScratchClear {
        user_id: row.try_get("user_id")?,
        vm_id: row.try_get("vm_id")?,
        agent_id: row.try_get("agent_id")?,
        task_id: row.try_get("task_id")?,
    })
}

#[async_trait]
impl ScratchClearStore for PgStore {
    async fn queue_scratch_clear(&self, clear: &ScratchClear) -> Result<(), StoreError> {
        let mut tx = self.begin(&clear.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(QUEUE_SQL)
            .bind(&clear.user_id)
            .bind(&clear.vm_id)
            .bind(&clear.agent_id)
            .bind(&clear.task_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn pending_scratch_clears(
        &self,
        user_id: &str,
        vm_id: &str,
        limit: i64,
    ) -> Result<Vec<ScratchClear>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let rows = sqlx::query(PENDING_SQL)
            .bind(user_id)
            .bind(vm_id)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        let clears = rows.iter().map(clear_of).collect::<Result<_, _>>();
        clears.map_err(|e| backend(&e))
    }

    async fn remove_scratch_clear(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(REMOVE_SQL)
            .bind(user_id)
            .bind(agent_id)
            .bind(task_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }
}
