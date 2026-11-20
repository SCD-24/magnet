//! Approvals and execution-token rows.

use serde_json::Value;
use sqlx::Row;

use super::{Store, Tx};

/// An approval to create.
#[derive(Debug, Clone, Copy)]
pub struct NewApproval<'a> {
    /// Approval id.
    pub id: &'a str,
    /// Owning user.
    pub user_id: &'a str,
    /// Agent.
    pub agent_id: &'a str,
    /// Task.
    pub task_id: &'a str,
    /// Request id.
    pub request_id: &'a str,
    /// Action hash.
    pub action_hash: &'a [u8],
    /// Risk class name.
    pub risk_class: &'a str,
    /// Action snapshot shown on the approval card.
    pub action: &'a Value,
    /// Seconds until the approval expires.
    pub ttl_secs: i64,
    /// Short code used to decide from a channel.
    pub channel_code: &'a str,
    /// Why the action can never become a standing rule; `None` when it can.
    pub not_convertible_reason: Option<&'a str>,
    /// Display-only origin of the proposal; `None` when there is no record (unknown).
    pub origin: Option<&'a Value>,
    /// Whether the destination gate asked for it (or the egress proxy raised it); display only.
    pub destination_gate: bool,
    /// The sub-agent that asked, when the task is a sub-agent's.
    pub sub_agent_id: Option<&'a str>,
    /// The role of the pull-request stage that raised it; `None` for any other approval.
    pub pr_stage: Option<&'a str>,
    /// Whether the pull-request stage asks once.
    pub pr_ask_once: bool,
    /// The gate commit a pull-request approval is given on.
    pub pr_gate_commit: Option<&'a str>,
}

/// An approval's channel code, for matching.
#[derive(Debug, Clone)]
pub struct ChannelCodeRow {
    /// Approval id.
    pub id: String,
    /// Stored channel code.
    pub code: String,
}

/// The current state of an approval.
#[derive(Debug, Clone)]
pub struct ApprovalRow {
    /// Approval id.
    pub id: String,
    /// Status (`pending` when unset).
    pub status: String,
    /// True when `expires_at` has passed.
    pub expired: bool,
    /// Hash stored on the approval.
    pub action_hash: Vec<u8>,
}

/// An approval as shown to a decision.
#[derive(Debug, Clone)]
pub struct ApprovalDetail {
    /// Approval id.
    pub id: String,
    /// Task the approval belongs to.
    pub task_id: String,
    /// Proposing agent.
    pub agent_id: String,
    /// Request id.
    pub request_id: String,
    /// Status (`pending` when unset).
    pub status: String,
    /// True when `expires_at` has passed.
    pub expired: bool,
    /// Hash stored on the approval.
    pub action_hash: Vec<u8>,
    /// Risk class name.
    pub risk_class: String,
    /// Action snapshot.
    pub action: Value,
}

/// An execution token row to persist.
#[derive(Debug, Clone, Copy)]
pub struct NewToken<'a> {
    /// Token id.
    pub jti: &'a str,
    /// Owning user.
    pub user_id: &'a str,
    /// Agent.
    pub agent_id: &'a str,
    /// Action hash.
    pub action_hash: &'a [u8],
    /// Destination.
    pub destination: &'a str,
    /// Credential handle.
    pub credential_handle: &'a str,
    /// Expiry, unix seconds.
    pub exp: i64,
    /// Signing key id.
    pub kid: &'a str,
}

impl Store {
    /// The user's approval `approval_id`; `None` when absent or owned by another user.
    pub async fn get_approval(
        &self,
        user_id: &str,
        approval_id: &str,
    ) -> Result<Option<ApprovalDetail>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(
            "SELECT id::text AS id, COALESCE(task_id::text, '') AS task_id, \
             COALESCE(agent_id::text, '') AS agent_id, COALESCE(request_id::text, '') AS rid, \
             COALESCE(status, 'pending') AS status, \
             (expires_at IS NOT NULL AND expires_at <= now()) AS expired, action_hash, \
             risk_class, COALESCE(action, '{}'::jsonb) AS action \
             FROM policy.approval WHERE id = $1::text",
        )
        .bind(approval_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        row.map(|r| {
            Ok(ApprovalDetail {
                id: r.try_get("id")?,
                task_id: r.try_get("task_id")?,
                agent_id: r.try_get("agent_id")?,
                request_id: r.try_get("rid")?,
                status: r.try_get("status")?,
                expired: r.try_get("expired")?,
                action_hash: r.try_get("action_hash")?,
                risk_class: r.try_get("risk_class")?,
                action: r.try_get("action")?,
            })
        })
        .transpose()
    }

    /// The user's pending, unexpired approvals that carry a channel code (large safety bound).
    pub async fn channel_codes(&self, user_id: &str) -> Result<Vec<ChannelCodeRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows = sqlx::query(
            "SELECT id::text AS id, channel_code FROM policy.approval \
             WHERE user_id = $1::text AND COALESCE(status, 'pending') = 'pending' \
             AND expires_at > now() AND channel_code IS NOT NULL ORDER BY id DESC",
        )
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        rows.iter()
            .map(|r| {
                Ok(ChannelCodeRow {
                    id: r.try_get("id")?,
                    code: r.try_get("channel_code")?,
                })
            })
            .collect()
    }

    /// The approval linked to `request_id`, if any.
    pub async fn approval_for_request(
        &self,
        user_id: &str,
        request_id: &str,
    ) -> Result<Option<ApprovalRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(
            "SELECT id::text AS id, COALESCE(status, 'pending') AS status, \
             (expires_at IS NOT NULL AND expires_at <= now()) AS expired, action_hash \
             FROM policy.approval WHERE request_id = $1::text ORDER BY id DESC LIMIT 1",
        )
        .bind(request_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        row.map(|r| {
            Ok(ApprovalRow {
                id: r.try_get("id")?,
                status: r.try_get("status")?,
                expired: r.try_get("expired")?,
                action_hash: r.try_get("action_hash")?,
            })
        })
        .transpose()
    }
}

/// Channel codes of the user's pending, unexpired approvals, inside `tx`.
pub async fn pending_channel_codes_in(
    tx: &mut Tx,
    user_id: &str,
) -> Result<Vec<String>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT channel_code FROM policy.approval WHERE user_id = $1::text \
         AND COALESCE(status, 'pending') = 'pending' AND expires_at > now() \
         AND channel_code IS NOT NULL LIMIT 10000",
    )
    .bind(user_id)
    .fetch_all(&mut **tx)
    .await?;
    rows.iter().map(|r| r.try_get("channel_code")).collect()
}

/// Creates a pending approval.
pub async fn insert_approval(tx: &mut Tx, a: &NewApproval<'_>) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO policy.approval (id, task_id, agent_id, action, status, expires_at, \
         user_id, action_hash, risk_class, request_id, channel_code, convertible, \
         not_convertible_reason, origin, destination_gate, sub_agent_id, pr_stage, pr_ask_once, \
         pr_gate_commit) VALUES ($1::text, $2::text, $3::text, $4, 'pending', \
         now() + make_interval(secs => $5::bigint), $6::text, $7, $8, $9::text, $10, $11, $12, \
         $13, $14, $15::text, $16, $17, $18)",
    )
    .bind(a.id)
    .bind(a.task_id)
    .bind(a.agent_id)
    .bind(a.action)
    .bind(a.ttl_secs)
    .bind(a.user_id)
    .bind(a.action_hash)
    .bind(a.risk_class)
    .bind(a.request_id)
    .bind(a.channel_code)
    .bind(a.not_convertible_reason.is_none())
    .bind(a.not_convertible_reason)
    .bind(a.origin)
    .bind(a.destination_gate)
    .bind(a.sub_agent_id)
    .bind(a.pr_stage)
    .bind(a.pr_ask_once)
    .bind(a.pr_gate_commit)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Records a decision on a pending, unexpired approval; false when it was not pending
/// (already decided, expired or consumed).
pub async fn decide_approval(
    tx: &mut Tx,
    approval_id: &str,
    approve: bool,
    decided_by: &str,
) -> Result<bool, sqlx::Error> {
    let status = if approve { "approved" } else { "denied" };
    let res = sqlx::query(
        "UPDATE policy.approval SET status = $2, decided_by = $3, decided_at = now() \
         WHERE id = $1::text AND COALESCE(status, 'pending') = 'pending' \
         AND expires_at > now()",
    )
    .bind(approval_id)
    .bind(status)
    .bind(decided_by)
    .execute(&mut **tx)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// Marks a pending approval whose deadline passed as expired; false when nothing changed.
pub async fn mark_expired(tx: &mut Tx, approval_id: &str) -> Result<bool, sqlx::Error> {
    let res = sqlx::query(
        "UPDATE policy.approval SET status = 'expired' \
         WHERE id = $1::text AND COALESCE(status, 'pending') = 'pending' \
         AND expires_at <= now()",
    )
    .bind(approval_id)
    .execute(&mut **tx)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// Records that the decision signal reached the workflow; false when already recorded.
pub async fn mark_signalled(tx: &mut Tx, approval_id: &str) -> Result<bool, sqlx::Error> {
    let res = sqlx::query(
        "UPDATE policy.approval SET signalled_at = now() \
         WHERE id = $1::text AND signalled_at IS NULL",
    )
    .bind(approval_id)
    .execute(&mut **tx)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// A decided approval whose workflow signal is unconfirmed.
#[derive(Debug, Clone)]
pub struct UnsignalledApproval {
    /// Approval id.
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// Task the approval belongs to.
    pub task_id: String,
    /// `approved` or `denied`.
    pub status: String,
}

/// Decided approvals across all users whose signal is unconfirmed (oldest first, at most
/// `limit`), via `policy.unsignalled_approvals`: the only cross-user read of `policy.approval`.
/// Runs outside any tenant transaction, so it never sets `app.user_id`.
pub async fn unsignalled_approvals(
    store: &Store,
    limit: i32,
) -> Result<Vec<UnsignalledApproval>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT id::text AS id, user_id::text AS user_id, task_id::text AS task_id, status \
         FROM policy.unsignalled_approvals($1)",
    )
    .bind(limit)
    .fetch_all(&store.pool)
    .await?;
    rows.iter()
        .map(|r| {
            Ok(UnsignalledApproval {
                id: r.try_get("id")?,
                user_id: r.try_get("user_id")?,
                task_id: r.try_get("task_id")?,
                status: r.try_get("status")?,
            })
        })
        .collect()
}

/// Consumes an approved approval; false when another call already did.
pub async fn consume_approval(tx: &mut Tx, approval_id: &str) -> Result<bool, sqlx::Error> {
    let res = sqlx::query(
        "UPDATE policy.approval SET consumed_at = now(), status = 'consumed' \
         WHERE id = $1::text AND status = 'approved' AND consumed_at IS NULL \
         AND expires_at > now()",
    )
    .bind(approval_id)
    .execute(&mut **tx)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// Persists an issued execution token (never the token itself).
pub async fn insert_token(tx: &mut Tx, t: &NewToken<'_>) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO policy.execution_token (jti, user_id, agent_id, action_hash, destination, \
         credential_handle, expires_at, kid, max_uses) VALUES ($1::text, $2::text, $3::text, $4, \
         $5, $6, to_timestamp($7::bigint), $8, 1)",
    )
    .bind(t.jti)
    .bind(t.user_id)
    .bind(t.agent_id)
    .bind(t.action_hash)
    .bind(t.destination)
    .bind(t.credential_handle)
    .bind(t.exp)
    .bind(t.kid)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
