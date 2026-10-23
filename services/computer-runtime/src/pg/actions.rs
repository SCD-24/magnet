//! `ActionStore` over `computer.action_execution` and `policy.policy_decision`.

use async_trait::async_trait;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::execute::{
    check, event_payload, replayable, result_summary, ActionRequest, ActionStore, Claim, Decision,
    Reason, EVENT_EXECUTED, EVENT_REFUSED, REASON_EXECUTION_FAILED, REASON_EXECUTION_RETRYABLE,
    STATUS_EXECUTED, STATUS_FAILED, STATUS_RELEASED, STATUS_STARTED,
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

/// The decision `req` names, as visible to `req.user_id` inside `tx`.
async fn read_decision(tx: &mut Tx, req: &ActionRequest) -> Result<Option<Decision>, sqlx::Error> {
    sqlx::query(
        "SELECT user_id::text AS user_id, agent_id::text AS agent_id, \
         task_id::text AS task_id, request_id::text AS request_id, tool_ref, action_hash, \
         outcome, superseded_at IS NOT NULL AS superseded, \
         extract(epoch FROM decided_at)::bigint AS decided \
         FROM policy.policy_decision WHERE id = $1::text",
    )
    .bind(&req.decision_id)
    .fetch_optional(&mut **tx)
    .await?
    .map(|r| decision_of(&r))
    .transpose()
}

/// The recorded summary of `req`'s decision when it was executed to completion and `found` (the
/// decision read in `tx`) is the one `req` was made for.
async fn replay_summary(
    tx: &mut Tx,
    req: &ActionRequest,
    found: Option<&Decision>,
) -> Result<Option<String>, sqlx::Error> {
    if !replayable(found, req) {
        return Ok(None);
    }
    let done: Option<Option<String>> = sqlx::query_scalar(
        "SELECT result_summary FROM computer.action_execution \
         WHERE decision_id = $1::text AND status = $2",
    )
    .bind(&req.decision_id)
    .bind(STATUS_EXECUTED)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(done.flatten())
}

/// Whether `req`'s decision has an execution row that holds it: any status but `released`.
async fn execution_exists(tx: &mut Tx, req: &ActionRequest) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM computer.action_execution \
         WHERE decision_id = $1::text AND status <> $2)",
    )
    .bind(&req.decision_id)
    .bind(STATUS_RELEASED)
    .fetch_one(&mut **tx)
    .await
}

#[async_trait]
impl ActionStore for PgStore {
    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let found = read_decision(&mut tx, req).await.map_err(|e| backend(&e))?;
        let summary = replay_summary(&mut tx, req, found.as_ref())
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(summary)
    }

    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        arrived: i64,
        now: i64,
        ttl: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let found = read_decision(&mut tx, req).await.map_err(|e| backend(&e))?;
        // A decision executed to completion is answered from the record, whatever its age.
        if let Some(summary) = replay_summary(&mut tx, req, found.as_ref())
            .await
            .map_err(|e| backend(&e))?
        {
            tx.commit().await.map_err(|e| backend(&e))?;
            return Ok(Ok(Claim::Executed(summary)));
        }
        // A decision that already has an execution row is used, whatever its age; a released
        // row holds nothing, so that decision is judged like a fresh one.
        let used = replayable(found.as_ref(), req)
            && execution_exists(&mut tx, req)
                .await
                .map_err(|e| backend(&e))?;
        let mut verdict = if used {
            Err(Reason::DecisionUsed)
        } else {
            check(found.as_ref(), req, arrived, ttl)
        };
        if verdict.is_ok() && held_by_user {
            verdict = Err(Reason::ControlHeldByUser);
        }
        if verdict.is_ok() {
            // The primary key arbitrates concurrent claims: the loser waits for the winner's
            // commit and then inserts nothing. A released row is taken over the same way: the
            // conflicting update locks it, and a loser re-checks the winner's `started`.
            let inserted = sqlx::query(
                "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status) \
                 VALUES ($1::text, $2::text, $3::text, $4) ON CONFLICT (decision_id) DO UPDATE \
                 SET status = $4, executed_at = now(), finished_at = NULL \
                 WHERE computer.action_execution.status = $5",
            )
            .bind(&req.decision_id)
            .bind(&req.user_id)
            .bind(&req.agent_id)
            .bind(STATUS_STARTED)
            .bind(STATUS_RELEASED)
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
        // Only a `started` row ends: a retry after a commit whose reply was lost appends nothing.
        let finished = sqlx::query(
            "UPDATE computer.action_execution SET status = $2, result_summary = $3, \
             finished_at = to_timestamp($4::bigint) WHERE decision_id = $1::text AND status = $5",
        )
        .bind(&req.decision_id)
        .bind(status)
        .bind(executed.then(|| result_summary(req)))
        .bind(now)
        .bind(STATUS_STARTED)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        if finished.rows_affected() == 1 {
            insert_action_event(&mut tx, req, event_type, reason, now)
                .await
                .map_err(|e| backend(&e))?;
        }
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn release(&self, req: &ActionRequest, now: i64) -> Result<(), StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let released = sqlx::query(
            "UPDATE computer.action_execution SET status = $2 \
             WHERE decision_id = $1::text AND status = $3",
        )
        .bind(&req.decision_id)
        .bind(STATUS_RELEASED)
        .bind(STATUS_STARTED)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        if released.rows_affected() == 1 {
            insert_action_event(
                &mut tx,
                req,
                EVENT_REFUSED,
                Some(REASON_EXECUTION_RETRYABLE),
                now,
            )
            .await
            .map_err(|e| backend(&e))?;
        }
        tx.commit().await.map_err(|e| backend(&e))
    }
}
