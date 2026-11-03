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

/// An approval as listed for one agent.
#[derive(Debug, Clone)]
pub struct AgentApprovalRow {
    /// Approval id.
    pub id: String,
    /// Task the approval belongs to.
    pub task_id: String,
    /// Proposing agent.
    pub agent_id: String,
    /// Action snapshot.
    pub action: Value,
    /// Risk class name.
    pub risk_class: String,
    /// Hex-encoded action hash.
    pub action_hash: String,
    /// Status.
    pub status: String,
    /// Expiry, microseconds since the Unix epoch.
    pub expires_micros: Option<i64>,
    /// Decision time, microseconds since the Unix epoch.
    pub decided_micros: Option<i64>,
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

    /// Up to `limit` of the user's approvals for `agent_id`, oldest id first, optionally
    /// restricted to `status` and to ids after `after`.
    pub async fn list_agent_approvals(
        &self,
        user_id: &str,
        agent_id: &str,
        status: Option<&str>,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<AgentApprovalRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows = sqlx::query(
            "SELECT id::text AS id, COALESCE(task_id::text, '') AS task_id, \
             COALESCE(agent_id::text, '') AS agent_id, COALESCE(action, '{}'::jsonb) AS action, \
             COALESCE(risk_class, '') AS risk_class, \
             COALESCE(encode(action_hash, 'hex'), '') AS action_hash, \
             COALESCE(status, 'pending') AS status, \
             (extract(epoch FROM expires_at) * 1000000)::bigint AS expires_micros, \
             (extract(epoch FROM decided_at) * 1000000)::bigint AS decided_micros \
             FROM policy.approval WHERE agent_id = $1::text \
             AND ($2::text IS NULL OR COALESCE(status, 'pending') = $2::text) \
             AND ($3::text IS NULL OR id > $3::text) ORDER BY id LIMIT $4",
        )
        .bind(agent_id)
        .bind(status)
        .bind(after)
        .bind(limit)
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        rows.iter()
            .map(|r| {
                Ok(AgentApprovalRow {
                    id: r.try_get("id")?,
                    task_id: r.try_get("task_id")?,
                    agent_id: r.try_get("agent_id")?,
                    action: r.try_get("action")?,
                    risk_class: r.try_get("risk_class")?,
                    action_hash: r.try_get("action_hash")?,
                    status: r.try_get("status")?,
                    expires_micros: r.try_get("expires_micros")?,
                    decided_micros: r.try_get("decided_micros")?,
                })
            })
            .collect()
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
         not_convertible_reason) VALUES ($1::text, $2::text, $3::text, $4, 'pending', \
         now() + make_interval(secs => $5::bigint), $6::text, $7, $8, $9::text, $10, $11, $12)",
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
