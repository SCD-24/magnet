//! The user's gate switches (`policy.user_skip_all`, `policy.agent_gate_override`). A missing row is
//! off. An agent's row holds two independent switches: `enabled` (the override) and `skip_all`.
//! Every call runs under the user's row-level security, so another user's rows are invisible.

use super::{Store, Tx};

/// For user `$1` and agent `$2`: whether skip-all is on, whether the agent's skip-all is on, and
/// whether the agent's override is on.
const SWITCHES_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.user_skip_all \
     WHERE user_id = $1::text AND enabled), \
     EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND skip_all), \
     EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND enabled)";

/// Whether skip-all is on for user `$1`.
const SKIP_ALL_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.user_skip_all \
     WHERE user_id = $1::text AND enabled)";

/// The agents of user `$1` whose override is on.
const OVERRIDES_SQL: &str = "SELECT agent_id::text FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND enabled ORDER BY agent_id";

/// The agents of user `$1` whose skip-all is on.
const AGENT_SKIP_ALLS_SQL: &str = "SELECT agent_id::text FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND skip_all ORDER BY agent_id";

/// Whether the skip-all of agent `$2` of user `$1` is on.
const AGENT_SKIP_ALL_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND skip_all)";

/// Whether the override of agent `$2` of user `$1` is on.
const OVERRIDE_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND enabled)";

const SET_SKIP_ALL_SQL: &str = "INSERT INTO policy.user_skip_all (user_id, enabled) \
     VALUES ($1::text, $2) ON CONFLICT (user_id) \
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()";

const SET_OVERRIDE_SQL: &str = "INSERT INTO policy.agent_gate_override \
     (user_id, agent_id, enabled) VALUES ($1::text, $2::text, $3) \
     ON CONFLICT (user_id, agent_id) \
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()";

/// Sets only the agent's skip-all; a new row's override stays off, an existing one's is kept.
const SET_AGENT_SKIP_ALL_SQL: &str = "INSERT INTO policy.agent_gate_override \
     (user_id, agent_id, skip_all) VALUES ($1::text, $2::text, $3) \
     ON CONFLICT (user_id, agent_id) \
     DO UPDATE SET skip_all = EXCLUDED.skip_all, updated_at = now()";

const CLEAR_USER_GRANTS_SQL: &str = "DELETE FROM policy.run_grant WHERE user_id = $1::text";

const CLEAR_AGENT_GRANTS_SQL: &str =
    "DELETE FROM policy.run_grant WHERE user_id = $1::text AND agent_id = $2::text";

impl Store {
    /// `(skip_all, agent_skip_all, agent_override)` of `agent_id` for `user_id`.
    pub async fn gate_switches(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<(bool, bool, bool), sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let found = sqlx::query_as(SWITCHES_SQL)
            .bind(user_id)
            .bind(agent_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(found)
    }

    /// `(skip_all, agents whose override is on, agents whose skip-all is on)` for `user_id`.
    pub async fn list_gate_switches(
        &self,
        user_id: &str,
    ) -> Result<(bool, Vec<String>, Vec<String>), sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let skip_all = skip_all_in(&mut tx, user_id).await?;
        let overrides = agent_ids_in(&mut tx, OVERRIDES_SQL, user_id).await?;
        let skip_alls = agent_ids_in(&mut tx, AGENT_SKIP_ALLS_SQL, user_id).await?;
        tx.rollback().await?;
        Ok((skip_all, overrides, skip_alls))
    }
}

/// Inside `tx`: the agent ids `sql` lists for `user_id`.
async fn agent_ids_in(
    tx: &mut Tx,
    sql: &'static str,
    user_id: &str,
) -> Result<Vec<String>, sqlx::Error> {
    let rows: Vec<(String,)> = sqlx::query_as(sql)
        .bind(user_id)
        .fetch_all(&mut **tx)
        .await?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

/// Inside `tx`: whether skip-all is on for `user_id`.
pub async fn skip_all_in(tx: &mut Tx, user_id: &str) -> Result<bool, sqlx::Error> {
    let (on,): (bool,) = sqlx::query_as(SKIP_ALL_SQL)
        .bind(user_id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(on)
}

/// Inside `tx`: whether the override of `agent_id` is on for `user_id`.
pub async fn agent_override_in(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
) -> Result<bool, sqlx::Error> {
    let (on,): (bool,) = sqlx::query_as(OVERRIDE_SQL)
        .bind(user_id)
        .bind(agent_id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(on)
}

/// Inside `tx`: whether the skip-all of `agent_id` is on for `user_id`.
pub async fn agent_skip_all_in(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
) -> Result<bool, sqlx::Error> {
    let (on,): (bool,) = sqlx::query_as(AGENT_SKIP_ALL_SQL)
        .bind(user_id)
        .bind(agent_id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(on)
}

/// Inside `tx`: stores skip-all for `user_id`.
pub async fn set_skip_all_in(tx: &mut Tx, user_id: &str, enabled: bool) -> Result<(), sqlx::Error> {
    sqlx::query(SET_SKIP_ALL_SQL)
        .bind(user_id)
        .bind(enabled)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Inside `tx`: stores the override of `agent_id` for `user_id`.
pub async fn set_agent_override_in(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
    enabled: bool,
) -> Result<(), sqlx::Error> {
    sqlx::query(SET_OVERRIDE_SQL)
        .bind(user_id)
        .bind(agent_id)
        .bind(enabled)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Inside `tx`: stores the skip-all of `agent_id` for `user_id`, leaving its override as it is.
pub async fn set_agent_skip_all_in(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
    enabled: bool,
) -> Result<(), sqlx::Error> {
    sqlx::query(SET_AGENT_SKIP_ALL_SQL)
        .bind(user_id)
        .bind(agent_id)
        .bind(enabled)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Inside `tx`: deletes every run grant of `user_id`; returns how many.
pub async fn clear_user_run_grants(tx: &mut Tx, user_id: &str) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(CLEAR_USER_GRANTS_SQL)
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    Ok(done.rows_affected())
}

/// Inside `tx`: deletes the run grants of `agent_id`; returns how many.
pub async fn clear_agent_run_grants(
    tx: &mut Tx,
    user_id: &str,
    agent_id: &str,
) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(CLEAR_AGENT_GRANTS_SQL)
        .bind(user_id)
        .bind(agent_id)
        .execute(&mut **tx)
        .await?;
    Ok(done.rows_affected())
}
