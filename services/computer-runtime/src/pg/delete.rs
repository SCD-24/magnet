//! Deleting an agent's own VM row over `computer.vm`: the row, its agent's settings and one
//! `computer.deleted` event in one transaction. Also `AgentRows`: a deleted agent's desktop and
//! control-lock rows on the VMs it does not own.

use std::collections::BTreeSet;

use async_trait::async_trait;
use serde_json::json;
use sqlx::Row;

use crate::machine::DeleteReason;
use crate::shared::key_belongs_to;
use crate::store::{AgentRef, AgentRows, DesktopRow, FolderBatch, StoreError, VmRow};

use super::rows::{desktop_of, DESKTOP_COLUMNS};
use super::shared::{lock_user, record_release};
use super::{backend, PgStore, Tx, EVENT_SOURCE};

/// Event type appended when an agent's own VM row is deleted.
const DELETED_EVENT_TYPE: &str = "computer.deleted";

/// Event type appended once per non-empty batch of an agent folder release.
const FOLDER_EVENT_TYPE: &str = "shared_file.agent_folder_released";

/// The rows of the agent's own folder (`agents/<agent>/…`, and a bare `agents/<agent>` row, which
/// a VM sync with `SHARED_SYNC_WRITE_SCOPE=off` can write), oldest path first. `starts_with` on a
/// bound parameter in the byte-wise collation: never `LIKE`, whose `_` and `%` are wildcards. The
/// trailing `/` keeps `agents/<agent>x/…` out.
const FOLDER_ROWS_SQL: &str = "SELECT id::text AS id, object_key FROM computer.shared_file \
     WHERE user_id = $1::text \
     AND (starts_with(path COLLATE \"C\", $2::text COLLATE \"C\") OR path = $3::text) \
     ORDER BY path LIMIT $4::bigint FOR UPDATE";

/// Appends one `computer.deleted` event for `row` inside `tx`.
async fn insert_deleted_event(
    tx: &mut Tx,
    row: &VmRow,
    reason: DeleteReason,
    now: i64,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "vm_id": row.id,
        "agent_id": row.agent_id,
        "reason": reason.as_str(),
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(&row.agent_id)
    .bind(DELETED_EVENT_TYPE)
    .bind(payload)
    .bind(now)
    .bind(&row.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Appends the system event of a non-empty folder release batch: the agent and counts only, never
/// a path or an object key (the change feed's tombstones carry the paths, as for any delete).
async fn insert_folder_event(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
    batch: FolderBatch,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "agent_id": agent_id,
        "files": batch.files,
        "keys_released": batch.keys,
        "keys_skipped": batch.skipped,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, clock_timestamp(), \
         $5::text, $6, 'system')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(agent_id)
    .bind(FOLDER_EVENT_TYPE)
    .bind(payload)
    .bind(user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Deletes the settings row of `agent_id` inside `tx`, if any.
async fn delete_settings_row(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM computer.agent_settings WHERE user_id = $1::text AND agent_id = $2::text",
    )
    .bind(user_id)
    .bind(agent_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Deletes `row` inside `tx` if its stored version is still `row.version` (its desktops
/// cascade), and for [`DeleteReason::AgentDeleted`] its agent's settings; `false` when the
/// version moved on.
async fn delete_rows(tx: &mut Tx, row: &VmRow, reason: DeleteReason) -> Result<bool, sqlx::Error> {
    let deleted = sqlx::query(
        "DELETE FROM computer.vm WHERE id = $1::text AND user_id = $2::text AND version = $3",
    )
    .bind(&row.id)
    .bind(&row.user_id)
    .bind(row.version)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if deleted == 0 {
        return Ok(false);
    }
    if reason == DeleteReason::AgentDeleted {
        let agent_id = row.agent_id.as_deref().unwrap_or_default();
        delete_settings_row(tx, &row.user_id, agent_id).await?;
    }
    Ok(true)
}

impl PgStore {
    /// Deletes `row` if its version still matches (its desktops cascade), for
    /// [`DeleteReason::AgentDeleted`] its agent's settings too, and appends one
    /// `computer.deleted` event, in one transaction; `false` (nothing changed) when the
    /// version moved on.
    pub(super) async fn delete_own_vm(
        &self,
        row: &VmRow,
        reason: DeleteReason,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        if !delete_rows(&mut tx, row, reason)
            .await
            .map_err(|e| backend(&e))?
        {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(false);
        }
        insert_deleted_event(&mut tx, row, reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(true)
    }

    /// One batch of [`AgentRows::release_folder_batch`], in one transaction.
    async fn release_folder_rows(
        &self,
        user_id: &str,
        agent_id: &str,
        limit: i64,
    ) -> Result<FolderBatch, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        lock_user(&mut tx, user_id).await.map_err(|e| backend(&e))?;
        let rows = sqlx::query(FOLDER_ROWS_SQL)
            .bind(user_id)
            .bind(format!("agents/{agent_id}/"))
            .bind(format!("agents/{agent_id}"))
            .bind(limit)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        if rows.is_empty() {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(FolderBatch::default());
        }
        let ids = rows.iter().map(|r| r.try_get::<String, _>("id"));
        let ids: Vec<String> = ids.collect::<Result<_, _>>().map_err(|e| backend(&e))?;
        let keys = rows.iter().map(|r| r.try_get::<String, _>("object_key"));
        let keys: BTreeSet<String> = keys.collect::<Result<_, _>>().map_err(|e| backend(&e))?;
        // The 0059 trigger writes each tombstone and the 0189 trigger makes retrieval forget it.
        sqlx::query(
            "DELETE FROM computer.shared_file \
             WHERE user_id = $1::text AND id::text = ANY($2::text[])",
        )
        .bind(user_id)
        .bind(&ids)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        let (own, other): (Vec<_>, Vec<_>) = keys.iter().partition(|k| key_belongs_to(user_id, k));
        for key in &own {
            record_release(&mut tx, user_id, key)
                .await
                .map_err(|e| StoreError::Backend(e.to_string()))?;
        }
        let batch = FolderBatch {
            files: ids.len(),
            keys: own.len(),
            skipped: other.len(),
        };
        insert_folder_event(&mut tx, user_id, agent_id, batch)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(batch)
    }

    /// Deletes the settings row of `agent_id`, if any.
    pub(super) async fn delete_agent_settings(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        delete_settings_row(&mut tx, user_id, agent_id)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }
}

#[async_trait]
impl AgentRows for PgStore {
    async fn agent_desktops(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<DesktopRow>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {DESKTOP_COLUMNS} FROM computer.desktop \
             WHERE user_id = $1::text AND agent_id = $2::text ORDER BY vm_id"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(agent_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        rows.iter()
            .map(desktop_of)
            .collect::<Result<_, _>>()
            .map_err(|e| backend(&e))
    }

    async fn delete_desktop(&self, desktop: &DesktopRow) -> Result<bool, StoreError> {
        let mut tx = self
            .begin(&desktop.user_id)
            .await
            .map_err(|e| backend(&e))?;
        let deleted = sqlx::query(
            "DELETE FROM computer.desktop \
             WHERE vm_id = $1::text AND agent_id = $2::text AND user_id = $3::text",
        )
        .bind(&desktop.vm_id)
        .bind(&desktop.agent_id)
        .bind(&desktop.user_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?
        .rows_affected();
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(deleted > 0)
    }

    async fn delete_control_lock(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        self.delete_lock_row(user_id, agent_id).await
    }

    async fn agent_exists(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        // Under the user's tenant, as `open_desktop` checks ownership: registry.agent's
        // tenant_isolation shows only this user's agents.
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let (exists,): (bool,) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM registry.agent \
             WHERE id = $2::text AND owner_id = $1::text)",
        )
        .bind(user_id)
        .bind(agent_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        Ok(exists)
    }

    async fn release_folder_batch(
        &self,
        user_id: &str,
        agent_id: &str,
        limit: i64,
    ) -> Result<FolderBatch, StoreError> {
        if !service_kit::mtls::is_ulid(agent_id) || !service_kit::mtls::is_ulid(user_id) {
            return Err(StoreError::Backend("id is not a ULID".into()));
        }
        self.release_folder_rows(user_id, agent_id, limit.clamp(1, 1_000))
            .await
    }

    async fn agents_with_rows(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError> {
        // Cross-tenant by design: only the SECURITY DEFINER function sees every tenant's rows.
        let rows = sqlx::query(
            "SELECT user_id::text AS user_id, agent_id::text AS agent_id \
             FROM computer.list_agents_with_rows($1, $2, $3::bigint::int)",
        )
        .bind(after.map_or("", |a| a.user_id.as_str()))
        .bind(after.map_or("", |a| a.agent_id.as_str()))
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(|r| {
                Ok(AgentRef {
                    user_id: r.try_get("user_id")?,
                    agent_id: r.try_get("agent_id")?,
                })
            })
            .collect::<Result<_, sqlx::Error>>()
            .map_err(|e| backend(&e))
    }

    async fn agents_with_folders(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError> {
        // Cross-tenant by design: only the SECURITY DEFINER function sees every tenant's rows.
        let rows = sqlx::query(
            "SELECT user_id, agent_id FROM computer.list_agents_with_folders($1, $2, $3::bigint::int)",
        )
        .bind(after.map_or("", |a| a.user_id.as_str()))
        .bind(after.map_or("", |a| a.agent_id.as_str()))
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(|r| {
                Ok(AgentRef {
                    user_id: r.try_get("user_id")?,
                    agent_id: r.try_get("agent_id")?,
                })
            })
            .collect::<Result<_, sqlx::Error>>()
            .map_err(|e| backend(&e))
    }
}
