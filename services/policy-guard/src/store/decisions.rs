use serde_json::Value;
use sqlx::Row;

use super::{Store, Tx};

pub const DECISION_LOCK_SQL: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('policy_decision:' || $1::text, 0))";

#[derive(Debug, Clone, Copy)]
pub struct NewDecision<'a> {
    pub id: &'a str,
    pub user_id: &'a str,
    pub agent_id: &'a str,
    pub task_id: &'a str,
    pub request_id: &'a str,
    pub action_hash: &'a [u8],
    pub outcome: &'a str,
    pub stage: &'a str,
    pub reason: &'a str,
    pub tool_ref: &'a str,
    pub sub_agent_id: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct DecisionRow {
    pub id: String,
    pub action_hash: Vec<u8>,
    pub outcome: String,
    pub stage: String,
    pub reason: String,
    pub age_secs: i64,
    pub decided_at: i64,
}

impl Store {
    pub async fn supersede_expired_allow(
        &self,
        user_id: &str,
        decision_id: &str,
        ttl_secs: i64,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        sqlx::query(DECISION_LOCK_SQL)
            .bind(decision_id)
            .execute(&mut *tx)
            .await?;
        let done = sqlx::query(
            "UPDATE policy.policy_decision d SET superseded_at = clock_timestamp() \
             WHERE d.id = $1::text AND d.outcome = 'allow' AND d.superseded_at IS NULL \
             AND d.decided_at < clock_timestamp() - ($2::bigint * interval '1 second') \
             AND NOT EXISTS (SELECT 1 FROM computer.action_execution e \
             WHERE e.decision_id = d.id AND e.status <> 'released')",
        )
        .bind(decision_id)
        .bind(ttl_secs)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(done.rows_affected() > 0)
    }

    pub async fn latest_decision(
        &self,
        user_id: &str,
        request_id: &str,
    ) -> Result<Option<DecisionRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = latest_decision_in(&mut tx, request_id).await?;
        tx.rollback().await?;
        Ok(row)
    }
}

impl Store {
    pub async fn append_task_event(
        &self,
        ids: (&str, &str, &str, &str),
        event_type: &str,
        payload: &Value,
    ) -> Result<(), sqlx::Error> {
        let mut tx = self.begin(ids.1).await?;
        insert_event(&mut tx, ids, event_type, payload).await?;
        tx.commit().await
    }

    pub async fn asked_by_always_ask(
        &self,
        user_id: &str,
        request_id: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (hit,): (bool,) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM policy.policy_decision WHERE request_id = $1::text \
             AND outcome = 'ask' AND stage = 'always_ask')",
        )
        .bind(request_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.rollback().await?;
        Ok(hit)
    }
}

pub async fn latest_decision_in(
    tx: &mut Tx,
    request_id: &str,
) -> Result<Option<DecisionRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id::text AS id, action_hash, outcome, stage, reason, \
         floor(extract(epoch FROM clock_timestamp() - decided_at))::bigint AS age_secs, \
         extract(epoch FROM decided_at)::bigint AS decided_at \
         FROM policy.policy_decision WHERE request_id = $1::text AND superseded_at IS NULL \
         ORDER BY decided_at DESC, id DESC LIMIT 1",
    )
    .bind(request_id)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| {
        Ok(DecisionRow {
            id: r.try_get("id")?,
            action_hash: r.try_get("action_hash")?,
            outcome: r.try_get("outcome")?,
            stage: r.try_get("stage")?,
            reason: r.try_get("reason")?,
            age_secs: r.try_get("age_secs")?,
            decided_at: r.try_get("decided_at")?,
        })
    })
    .transpose()
}

pub async fn lock_request(tx: &mut Tx, request_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(request_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub async fn insert_decision(tx: &mut Tx, d: &NewDecision<'_>) -> Result<i64, sqlx::Error> {
    let (decided_at,): (i64,) = sqlx::query_as(
        "INSERT INTO policy.policy_decision (id, user_id, agent_id, task_id, action_hash, \
         outcome, stage, reason, decided_at, request_id, tool_ref, sub_agent_id) \
         VALUES ($1::text, $2::text, $3::text, $4::text, $5, $6, $7, $8, clock_timestamp(), \
         $9::text, $10, $11::text) RETURNING extract(epoch FROM decided_at)::bigint",
    )
    .bind(d.id)
    .bind(d.user_id)
    .bind(d.agent_id)
    .bind(d.task_id)
    .bind(d.action_hash)
    .bind(d.outcome)
    .bind(d.stage)
    .bind(d.reason)
    .bind(d.request_id)
    .bind(d.tool_ref)
    .bind(d.sub_agent_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(decided_at)
}

pub async fn insert_event(
    tx: &mut Tx,
    ids: (&str, &str, &str, &str),
    event_type: &str,
    payload: &Value,
) -> Result<(), sqlx::Error> {
    let (event_id, user_id, agent_id, task_id) = ids;
    let ids = (event_id, user_id, Some(agent_id), Some(task_id));
    append_event(tx, ids, event_type, payload).await
}

pub async fn task_has_host_event(
    tx: &mut Tx,
    task_id: &str,
    event_type: &str,
    host: &str,
) -> Result<bool, sqlx::Error> {
    let (found,): (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM event_log.event \
         WHERE task_id = $1::text AND type = $2 AND payload->>'host' = $3)",
    )
    .bind(task_id)
    .bind(event_type)
    .bind(host)
    .fetch_one(&mut **tx)
    .await?;
    Ok(found)
}

pub async fn insert_user_event(
    tx: &mut Tx,
    (event_id, user_id, agent_id): (&str, &str, Option<&str>),
    event_type: &str,
    payload: &Value,
) -> Result<(), sqlx::Error> {
    let ids = (event_id, user_id, agent_id, None);
    append_event(tx, ids, event_type, payload).await
}

async fn append_event(
    tx: &mut Tx,
    (event_id, user_id, agent_id, task_id): (&str, &str, Option<&str>, Option<&str>),
    event_type: &str,
    payload: &Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, $3::text, $4, $5, clock_timestamp(), \
         $6::text, 'policy-guard', 'system')",
    )
    .bind(event_id)
    .bind(agent_id)
    .bind(task_id)
    .bind(event_type)
    .bind(payload)
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
