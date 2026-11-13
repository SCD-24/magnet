//! `SettingsStore` over `computer.agent_settings`.

use async_trait::async_trait;
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::settings::{Change, Settings, SettingsStore, EVENT_TYPE as SETTINGS_EVENT_TYPE};
use crate::size::{SizeFailure, SizeRequest};
use crate::store::StoreError;

use super::{backend, code_of, PgStore, Tx, EVENT_SOURCE, INSUFFICIENT_PRIVILEGE};

const SETTINGS_COLUMNS: &str =
    "isolated, shared_enabled, root_enabled, version, vcpus, mem_mib, workspace_gib, size_failure";

/// A nullable int column holding a size, which the columns' checks keep positive.
fn size_of(r: &PgRow, column: &str) -> Result<Option<u32>, sqlx::Error> {
    let value: Option<i32> = r.try_get(column)?;
    value
        .map(|v| u32::try_from(v).map_err(|e| sqlx::Error::Decode(format!("{column}: {e}").into())))
        .transpose()
}

/// A size as its nullable int column; a value too large for it was refused long before.
fn column_of(value: Option<u32>) -> Option<i32> {
    value.map(|v| i32::try_from(v).unwrap_or(i32::MAX))
}

fn settings_of(r: &PgRow) -> Result<Settings, sqlx::Error> {
    Ok(Settings {
        isolated: r.try_get("isolated")?,
        shared_enabled: r.try_get("shared_enabled")?,
        root_enabled: r.try_get("root_enabled")?,
        version: r.try_get("version")?,
        size: SizeRequest {
            vcpus: size_of(r, "vcpus")?,
            mem_mib: size_of(r, "mem_mib")?,
            workspace_gib: size_of(r, "workspace_gib")?,
        },
        size_failure: r
            .try_get::<Option<String>, _>("size_failure")?
            .as_deref()
            .and_then(SizeFailure::parse),
    })
}

/// Appends one `computer.settings_changed` event inside `tx`.
async fn insert_settings_event(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
    saved: &Settings,
    now: i64,
) -> Result<(), sqlx::Error> {
    let payload = json!({
        "agent_id": agent_id,
        "isolated": saved.isolated,
        "shared_enabled": saved.shared_enabled,
        "root_enabled": saved.root_enabled,
        "version": saved.version,
        "vcpus": saved.size.vcpus,
        "mem_mib": saved.size.mem_mib,
        "workspace_gib": saved.size.workspace_gib,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(agent_id)
    .bind(SETTINGS_EVENT_TYPE)
    .bind(payload)
    .bind(now)
    .bind(user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[async_trait]
impl SettingsStore for PgStore {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {SETTINGS_COLUMNS} FROM computer.agent_settings \
             WHERE user_id = $1::text AND agent_id = $2::text"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| settings_of(&r))
            .transpose()
            .map(|s| s.unwrap_or(Settings::DEFAULT))
            .map_err(|e| backend(&e))
    }

    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        now: i64,
    ) -> Result<Option<Settings>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        // Version 0 means no row yet: insert (a concurrent first writer wins the conflict);
        // otherwise compare-and-set on the version.
        let res = if change.expected_version == 0 {
            let sql = format!(
                "INSERT INTO computer.agent_settings (user_id, agent_id, isolated, shared_enabled, \
                 updated_at, vcpus, mem_mib, workspace_gib, root_enabled) \
                 VALUES ($1::text, $2::text, $3, $4, to_timestamp($5::bigint), $6, $7, $8, $9) \
                 ON CONFLICT (user_id, agent_id) DO NOTHING RETURNING {SETTINGS_COLUMNS}"
            );
            sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(user_id)
                .bind(agent_id)
                .bind(change.isolated)
                .bind(change.shared_enabled)
                .bind(now)
                .bind(column_of(change.size.vcpus))
                .bind(column_of(change.size.mem_mib))
                .bind(column_of(change.size.workspace_gib))
                .bind(change.root_enabled)
                .fetch_optional(&mut *tx)
                .await
        } else {
            let sql = format!(
                "UPDATE computer.agent_settings SET isolated = $3, shared_enabled = $4, \
                 version = version + 1, updated_at = to_timestamp($5::bigint), vcpus = $7, \
                 mem_mib = $8, workspace_gib = $9, root_enabled = $10, size_failure = CASE \
                 WHEN (vcpus, mem_mib, workspace_gib) IS NOT DISTINCT FROM ($7::int, $8::int, $9::int) \
                 THEN size_failure END \
                 WHERE user_id = $1::text AND agent_id = $2::text AND version = $6 \
                 RETURNING {SETTINGS_COLUMNS}"
            );
            sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(user_id)
                .bind(agent_id)
                .bind(change.isolated)
                .bind(change.shared_enabled)
                .bind(now)
                .bind(change.expected_version)
                .bind(column_of(change.size.vcpus))
                .bind(column_of(change.size.mem_mib))
                .bind(column_of(change.size.workspace_gib))
                .bind(change.root_enabled)
                .fetch_optional(&mut *tx)
                .await
        };
        let saved = res.map_err(|e| {
            // The tenant policy only admits settings for agents the user owns.
            if code_of(&e).as_deref() == Some(INSUFFICIENT_PRIVILEGE) {
                StoreError::AgentNotOwned
            } else {
                backend(&e)
            }
        })?;
        let Some(r) = saved else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let settings = settings_of(&r).map_err(|e| backend(&e))?;
        insert_settings_event(&mut tx, user_id, agent_id, &settings, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(settings))
    }

    async fn set_size_failure(
        &self,
        user_id: &str,
        agent_id: &str,
        failure: Option<SizeFailure>,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.agent_settings SET size_failure = $3 \
             WHERE user_id = $1::text AND agent_id = $2::text",
        )
        .bind(user_id)
        .bind(agent_id)
        .bind(failure.map(SizeFailure::as_str))
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn shared_root_agents(&self, user_id: &str) -> Result<Vec<String>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let agents: Vec<String> = sqlx::query_scalar(
            "SELECT agent_id FROM computer.agent_settings \
             WHERE user_id = $1::text AND NOT isolated AND root_enabled ORDER BY agent_id",
        )
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        Ok(agents)
    }
}
