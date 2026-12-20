use serde_json::Value;
use sqlx::Row;

use super::{Store, Tx};

#[derive(Debug, Clone, Copy)]
pub struct NewApproval<'a> {
    pub id: &'a str,
    pub user_id: &'a str,
    pub agent_id: &'a str,
    pub task_id: &'a str,
    pub request_id: &'a str,
    pub action_hash: &'a [u8],
    pub risk_class: &'a str,
    pub action: &'a Value,
    pub ttl_secs: i64,
    pub channel_code: &'a str,
    pub not_convertible_reason: Option<&'a str>,
    pub origin: Option<&'a Value>,
    pub destination_gate: bool,
    pub sub_agent_id: Option<&'a str>,
    pub pr_stage: Option<&'a str>,
    pub pr_ask_once: bool,
    pub pr_gate_commit: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct ChannelCodeRow {
    pub id: String,
    pub code: String,
}

#[derive(Debug, Clone)]
pub struct ApprovalRow {
    pub id: String,
    pub status: String,
    pub expired: bool,
    pub action_hash: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ApprovalDetail {
    pub id: String,
    pub task_id: String,
    pub agent_id: String,
    pub request_id: String,
    pub status: String,
    pub expired: bool,
    pub action_hash: Vec<u8>,
    pub risk_class: String,
    pub action: Value,
}

#[derive(Debug, Clone, Copy)]
pub struct NewToken<'a> {
    pub jti: &'a str,
    pub user_id: &'a str,
    pub agent_id: &'a str,
    pub action_hash: &'a [u8],
    pub destination: &'a str,
    pub credential_handle: &'a str,
    pub exp: i64,
    pub kid: &'a str,
}

impl Store {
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

#[derive(Debug, Clone)]
pub struct UnsignalledApproval {
    pub id: String,
    pub user_id: String,
    pub task_id: String,
    pub status: String,
}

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
