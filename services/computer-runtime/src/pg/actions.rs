//! `ActionStore` over `computer.action_execution` and `policy.policy_decision`.

use async_trait::async_trait;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::execute::{
    check, event_payload, result_summary, ActionRequest, ActionStore, Claim, Decision, Reason,
    EVENT_EXECUTED, EVENT_REFUSED, REASON_EXECUTION_FAILED, STATUS_EXECUTED, STATUS_FAILED,
    STATUS_STARTED,
};
use crate::store::StoreError;

use super::{backend, PgStore, Tx, EVENT_SOURCE};

/// Appends one computer action audit event inside `tx`. The payload carries identifiers only.
async fn insert_action_event(
    tx: &mut Tx,
    req: &ActionRequest,
    event_type: &str,
    reason: Option<&str>,
    now: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::new().to_string())
    .bind(&req.agent_id)
    .bind(event_type)
    .bind(event_payload(req, reason))
    .bind(now)
    .bind(&req.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn decision_of(r: &PgRow) -> Result<Decision, sqlx::Error> {
    let outcome: String = r.try_get("outcome")?;
    Ok(Decision {
        user_id: r.try_get("user_id")?,
        agent_id: r.try_get("agent_id")?,
        task_id: r.try_get("task_id")?,
        request_id: r.try_get("request_id")?,
        tool_ref: r.try_get("tool_ref")?,
        action_hash: r.try_get("action_hash")?,
        allowed: outcome == "allow",
        superseded: r.try_get("superseded")?,
        decided_at: r.try_get("decided")?,
    })
}

#[async_trait]
impl ActionStore for PgStore {
    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
        ttl: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let found = sqlx::query(
            "SELECT user_id::text AS user_id, agent_id::text AS agent_id, \
             task_id::text AS task_id, request_id::text AS request_id, tool_ref, action_hash, \
             outcome, superseded_at IS NOT NULL AS superseded, \
             extract(epoch FROM decided_at)::bigint AS decided \
             FROM policy.policy_decision WHERE id = $1::text",
        )
        .bind(&req.decision_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| backend(&e))?
        .map(|r| decision_of(&r))
        .transpose()
        .map_err(|e| backend(&e))?;
        // A decision executed to completion is answered from the record, whatever its age.
        if check(found.as_ref(), req, now, i64::MAX).is_ok() {
            let done: Option<Option<String>> = sqlx::query_scalar(
                "SELECT result_summary FROM computer.action_execution \
                 WHERE decision_id = $1::text AND status = $2",
            )
            .bind(&req.decision_id)
            .bind(STATUS_EXECUTED)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
            if let Some(Some(summary)) = done {
                tx.commit().await.map_err(|e| backend(&e))?;
                return Ok(Ok(Claim::Executed(summary)));
            }
        }
        let mut verdict = check(found.as_ref(), req, now, ttl);
        if verdict.is_ok() && held_by_user {
            verdict = Err(Reason::ControlHeldByUser);
        }
        if verdict.is_ok() {
            // The primary key arbitrates concurrent claims: the loser waits for the winner's
            // commit and then inserts nothing.
            let inserted = sqlx::query(
                "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status) \
                 VALUES ($1::text, $2::text, $3::text, $4) ON CONFLICT (decision_id) DO NOTHING",
            )
            .bind(&req.decision_id)
            .bind(&req.user_id)
            .bind(&req.agent_id)
            .bind(STATUS_STARTED)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
            if inserted.rows_affected() == 0 {
                verdict = Err(Reason::DecisionUsed);
            }
        }
        if let Err(reason) = verdict {
            insert_action_event(&mut tx, req, EVENT_REFUSED, Some(reason.as_str()), now)
                .await
                .map_err(|e| backend(&e))?;
        }
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(verdict.map(|()| Claim::Run))
    }

    async fn finish(
        &self,
        req: &ActionRequest,
        executed: bool,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let (status, event_type, reason) = if executed {
            (STATUS_EXECUTED, EVENT_EXECUTED, None)
        } else {
            (STATUS_FAILED, EVENT_REFUSED, Some(REASON_EXECUTION_FAILED))
        };
        sqlx::query(
            "UPDATE computer.action_execution SET status = $2, result_summary = $3, \
             finished_at = to_timestamp($4::bigint) WHERE decision_id = $1::text",
        )
        .bind(&req.decision_id)
        .bind(status)
        .bind(executed.then(|| result_summary(req)))
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        insert_action_event(&mut tx, req, event_type, reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }
}
