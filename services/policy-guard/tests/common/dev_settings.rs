//! Seeds for the development setting reads: the user's stored `registry_hosts` value, a
//! `job_minutes_max` cap, and open tasks of the agent with or without a run, attended or not.

use serde_json::Value;

use super::{new_id, Seed};

impl Seed {
    /// Stores `value` as the user's `registry_hosts` setting, as the tenant, unchecked.
    pub async fn set_registry_hosts(&self, value: &Value) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value) \
             VALUES ($1::text, 'user', '', 'registry_hosts', $2::jsonb) \
             ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value",
        )
        .bind(&self.user)
        .bind(value.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// Stores `minutes` as the `job_minutes_max` setting, as the tenant: the user's row when
    /// `agent` is `None`, else that agent's row.
    pub async fn set_job_minutes_max(&self, agent: Option<&str>, minutes: i64) {
        let (scope, scope_id) = agent.map_or(("user", ""), |a| ("agent", a));
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value) \
             VALUES ($1::text, $2, $3, 'job_minutes_max', to_jsonb($4::bigint)) \
             ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value",
        )
        .bind(&self.user)
        .bind(scope)
        .bind(scope_id)
        .bind(minutes)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// A new running task of this agent, in `run` when given, unattended when `unattended`;
    /// returns its id.
    pub async fn open_task(&self, run: Option<&str>, unattended: bool) -> String {
        let id = new_id();
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             status, run_id, unattended) \
             VALUES ($1::text, $2::text, $3::text, 'normal', 0, 'running', $4::text, $5)",
        )
        .bind(&id)
        .bind(&self.agent)
        .bind(&self.user)
        .bind(run)
        .bind(unattended)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        id
    }

    /// `cleanup`, plus the user's development settings.
    pub async fn cleanup_dev_settings(&self) {
        let mut tx = self.tx().await;
        sqlx::query("DELETE FROM runtime.dev_setting")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        self.cleanup().await;
    }
}
