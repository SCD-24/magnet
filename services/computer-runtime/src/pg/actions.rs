//! `ActionStore` over `computer.action_execution` and `policy.policy_decision`.

use async_trait::async_trait;
use serde_json::Value;

use crate::desktop::AgentOutput;
use crate::execute::{
    check, event_payload, result_summary, tool_outcome_payload, with_output, ActionRequest,
    ActionStore, Claim, Decision, Reason, EVENT_EXECUTED, EVENT_REFUSED, EVENT_TOOL_OUTCOME,
    REASON_EXECUTION_FAILED, REASON_EXECUTION_RETRYABLE, STATUS_EXECUTED, STATUS_FAILED,
    STATUS_RELEASED, STATUS_STARTED,
};
use crate::store::StoreError;

use super::{backend, PgStore, Tx, EVENT_SOURCE};

/// Takes the transaction-scoped advisory lock of one decision (`$1` = decision id). It is the
/// first statement of every claim, and the Policy Guard's supersede of an expired ALLOW takes the
/// same lock first: the two serialize per decision, and at read committed whichever runs second
/// sees the other's committed write (the claim sees `superseded_at`, the supersede sees the
/// `started` row). It must stay identical to `policy_guard::store::DECISION_LOCK_SQL`.
pub const DECISION_LOCK_SQL: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('policy_decision:' || $1::text, 0))";

/// Appends one computer action audit event inside `tx`. The payload carries identifiers only.
async fn insert_action_event(
    tx: &mut Tx,
    req: &ActionRequest,
    event_type: &str,
    reason: Option<&str>,
    output: Option<&AgentOutput>,
    now: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, to_timestamp($5::bigint), \
         $6::text, $7, 'system')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(&req.agent_id)
    .bind(event_type)
    .bind(with_output(event_payload(req, reason), output))
    .bind(now)
    .bind(&req.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Appends the `tool.outcome` event of an executed `req` inside `tx`, under the request's own
/// task id. The payload carries identifiers and the value-free call shape only.
async fn insert_tool_outcome(
    tx: &mut Tx,
    req: &ActionRequest,
    summary: &Value,
    output: Option<&AgentOutput>,
    now: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, $3::text, $4, $5, \
         to_timestamp($6::bigint), $7::text, $8, 'system')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(&req.agent_id)
    .bind(&req.task_id)
    .bind(EVENT_TOOL_OUTCOME)
    .bind(tool_outcome_payload(req, summary, output))
    .bind(now)
    .bind(&req.user_id)
    .bind(EVENT_SOURCE)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The decision `req` names, as visible to `req.user_id` inside `tx`: whether it was superseded
/// and the reason the guard wrote, since the verified action token already binds `req` to it.
async fn read_decision(tx: &mut Tx, req: &ActionRequest) -> Result<Option<Decision>, sqlx::Error> {
    let row: Option<(bool, Option<String>)> = sqlx::query_as(
        "SELECT superseded_at IS NOT NULL, reason FROM policy.policy_decision \
         WHERE id = $1::text",
    )
    .bind(&req.decision_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(superseded, reason)| Decision { superseded, reason }))
}

/// The recorded summary of `req`'s decision when it was executed to completion.
async fn replay_summary(tx: &mut Tx, req: &ActionRequest) -> Result<Option<String>, sqlx::Error> {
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
    async fn decision_reason(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let found = read_decision(&mut tx, req).await.map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(found.and_then(|d| d.reason))
    }

    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let summary = replay_summary(&mut tx, req)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(summary)
    }

    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        // First statement: serializes with the guard's supersede of this decision.
        sqlx::query(DECISION_LOCK_SQL)
            .bind(&req.decision_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        // A decision executed to completion is answered from the record, whatever the token's
        // expiry.
        if let Some(summary) = replay_summary(&mut tx, req)
            .await
            .map_err(|e| backend(&e))?
        {
            tx.commit().await.map_err(|e| backend(&e))?;
            return Ok(Ok(Claim::Executed(summary)));
        }
        let found = read_decision(&mut tx, req).await.map_err(|e| backend(&e))?;
        // A decision that already has an execution row is used, whatever the token's expiry; a
        // released row holds nothing, so that decision is judged like a fresh one.
        let used = found.is_some()
            && execution_exists(&mut tx, req)
                .await
                .map_err(|e| backend(&e))?;
        let mut verdict = if used {
            Err(Reason::DecisionUsed)
        } else {
            check(found.as_ref(), req)
        };
        if verdict.is_ok() && held_by_user {
            verdict = Err(Reason::ControlHeldByUser);
        }
        let claim_id = ulid::Ulid::generate().to_string();
        if verdict.is_ok() {
            // The primary key arbitrates concurrent claims: the loser waits for the winner's
            // commit and then inserts nothing. A released row is taken over the same way: the
            // conflicting update locks it, and a loser re-checks the winner's `started`. Either
            // way the row gets a fresh claim id, so the previous claim can no longer end it.
            let inserted = sqlx::query(
                "INSERT INTO computer.action_execution \
                 (decision_id, user_id, agent_id, status, claim_id) \
                 VALUES ($1::text, $2::text, $3::text, $4, $6) ON CONFLICT (decision_id) DO UPDATE \
                 SET status = $4, claim_id = $6, executed_at = now(), finished_at = NULL \
                 WHERE computer.action_execution.status = $5",
            )
            .bind(&req.decision_id)
            .bind(&req.user_id)
            .bind(&req.agent_id)
            .bind(STATUS_STARTED)
            .bind(STATUS_RELEASED)
            .bind(&claim_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
            if inserted.rows_affected() == 0 {
                verdict = Err(Reason::DecisionUsed);
            }
        }
        if let Err(reason) = verdict {
            insert_action_event(
                &mut tx,
                req,
                EVENT_REFUSED,
                Some(reason.as_str()),
                None,
                now,
            )
            .await
            .map_err(|e| backend(&e))?;
        }
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(verdict.map(|()| Claim::Run(claim_id)))
    }

    async fn finish(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        executed: bool,
        output: Option<&AgentOutput>,
        summary: &Value,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let (status, event_type, reason) = if executed {
            (STATUS_EXECUTED, EVENT_EXECUTED, None)
        } else {
            (STATUS_FAILED, EVENT_REFUSED, Some(REASON_EXECUTION_FAILED))
        };
        // Only a `started` row of this claim ends: a retry after a commit whose reply was lost
        // appends nothing, and neither ends a later claim of the same decision.
        let finished = sqlx::query(
            "UPDATE computer.action_execution SET status = $2, result_summary = $3, \
             finished_at = to_timestamp($4::bigint) \
             WHERE decision_id = $1::text AND status = $5 AND claim_id = $6",
        )
        .bind(&req.decision_id)
        .bind(status)
        .bind(executed.then(|| result_summary(req)))
        .bind(now)
        .bind(STATUS_STARTED)
        .bind(claim_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        if finished.rows_affected() == 1 {
            insert_action_event(
                &mut tx,
                req,
                event_type,
                reason,
                output.filter(|_| executed),
                now,
            )
            .await
            .map_err(|e| backend(&e))?;
            if executed {
                insert_tool_outcome(&mut tx, req, summary, output, now)
                    .await
                    .map_err(|e| backend(&e))?;
            }
        }
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn release(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&req.user_id).await.map_err(|e| backend(&e))?;
        let released = sqlx::query(
            "UPDATE computer.action_execution SET status = $2 \
             WHERE decision_id = $1::text AND status = $3 AND claim_id = $4",
        )
        .bind(&req.decision_id)
        .bind(STATUS_RELEASED)
        .bind(STATUS_STARTED)
        .bind(claim_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        if released.rows_affected() == 1 {
            insert_action_event(
                &mut tx,
                req,
                EVENT_REFUSED,
                Some(REASON_EXECUTION_RETRYABLE),
                None,
                now,
            )
            .await
            .map_err(|e| backend(&e))?;
        }
        tx.commit().await.map_err(|e| backend(&e))
    }
}
