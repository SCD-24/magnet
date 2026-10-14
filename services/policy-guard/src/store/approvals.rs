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

/// Creates a pending approval.
pub async fn insert_approval(tx: &mut Tx, a: &NewApproval<'_>) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO policy.approval (id, task_id, agent_id, action, status, expires_at, \
         user_id, action_hash, risk_class, request_id) VALUES ($1::text, $2::text, $3::text, \
         $4, 'pending', now() + make_interval(secs => $5::bigint), $6::text, $7, $8, \
         $9::text)",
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
    .execute(&mut **tx)
    .await?;
    Ok(())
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
