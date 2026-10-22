//! `SettingsStore` over `computer.agent_settings`.

use async_trait::async_trait;
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::settings::{Change, Settings, SettingsStore, EVENT_TYPE as SETTINGS_EVENT_TYPE};
use crate::store::StoreError;

use super::{backend, code_of, PgStore, Tx, EVENT_SOURCE, INSUFFICIENT_PRIVILEGE};

const SETTINGS_COLUMNS: &str = "isolated, shared_enabled, version";

fn settings_of(r: &PgRow) -> Result<Settings, sqlx::Error> {
    Ok(Settings {
        isolated: r.try_get("isolated")?,
        shared_enabled: r.try_get("shared_enabled")?,
        version: r.try_get("version")?,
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
        "version": saved.version,
    });
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::new().to_string())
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
        let row = sqlx::query(&sql)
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
                 updated_at) VALUES ($1::text, $2::text, $3, $4, to_timestamp($5::bigint)) \
                 ON CONFLICT (user_id, agent_id) DO NOTHING RETURNING {SETTINGS_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(user_id)
                .bind(agent_id)
                .bind(change.isolated)
                .bind(change.shared_enabled)
                .bind(now)
                .fetch_optional(&mut *tx)
                .await
        } else {
            let sql = format!(
                "UPDATE computer.agent_settings SET isolated = $3, shared_enabled = $4, \
                 version = version + 1, updated_at = to_timestamp($5::bigint) \
                 WHERE user_id = $1::text AND agent_id = $2::text AND version = $6 \
                 RETURNING {SETTINGS_COLUMNS}"
            );
            sqlx::query(&sql)
                .bind(user_id)
                .bind(agent_id)
                .bind(change.isolated)
                .bind(change.shared_enabled)
                .bind(now)
                .bind(change.expected_version)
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
}
