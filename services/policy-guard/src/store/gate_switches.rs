use super::{Store, Tx};

const SWITCHES_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.user_skip_all \
     WHERE user_id = $1::text AND enabled), \
     EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND skip_all), \
     EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND enabled)";

const SKIP_ALL_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.user_skip_all \
     WHERE user_id = $1::text AND enabled)";

const OVERRIDES_SQL: &str = "SELECT agent_id::text FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND enabled ORDER BY agent_id";

const AGENT_SKIP_ALLS_SQL: &str = "SELECT agent_id::text FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND skip_all ORDER BY agent_id";

const AGENT_SKIP_ALL_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND skip_all)";

const OVERRIDE_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.agent_gate_override \
     WHERE user_id = $1::text AND agent_id = $2::text AND enabled)";

const SET_SKIP_ALL_SQL: &str = "INSERT INTO policy.user_skip_all (user_id, enabled) \
     VALUES ($1::text, $2) ON CONFLICT (user_id) \
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()";

const SET_OVERRIDE_SQL: &str = "INSERT INTO policy.agent_gate_override \
     (user_id, agent_id, enabled) VALUES ($1::text, $2::text, $3) \
     ON CONFLICT (user_id, agent_id) \
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()";

const SET_AGENT_SKIP_ALL_SQL: &str = "INSERT INTO policy.agent_gate_override \
     (user_id, agent_id, skip_all) VALUES ($1::text, $2::text, $3) \
     ON CONFLICT (user_id, agent_id) \
     DO UPDATE SET skip_all = EXCLUDED.skip_all, updated_at = now()";

const CLEAR_USER_GRANTS_SQL: &str = "DELETE FROM policy.run_grant WHERE user_id = $1::text";

const CLEAR_AGENT_GRANTS_SQL: &str =
    "DELETE FROM policy.run_grant WHERE user_id = $1::text AND agent_id = $2::text";

impl Store {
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

pub async fn skip_all_in(tx: &mut Tx, user_id: &str) -> Result<bool, sqlx::Error> {
    let (on,): (bool,) = sqlx::query_as(SKIP_ALL_SQL)
        .bind(user_id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(on)
}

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

pub async fn set_skip_all_in(tx: &mut Tx, user_id: &str, enabled: bool) -> Result<(), sqlx::Error> {
    sqlx::query(SET_SKIP_ALL_SQL)
        .bind(user_id)
        .bind(enabled)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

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

pub async fn clear_user_run_grants(tx: &mut Tx, user_id: &str) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(CLEAR_USER_GRANTS_SQL)
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    Ok(done.rows_affected())
}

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
