//! An agent's approvals as listed to its owner.

use serde_json::Value;
use sqlx::Row;

use super::Store;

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
    /// Display-only origin of the proposal; `None` when unknown.
    pub origin: Option<Value>,
    /// Whether the destination gate asked for it; display only.
    pub destination_gate: bool,
}

impl Store {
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
             (extract(epoch FROM decided_at) * 1000000)::bigint AS decided_micros, origin, \
             destination_gate \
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
                    origin: r.try_get("origin")?,
                    destination_gate: r.try_get("destination_gate")?,
                })
            })
            .collect()
    }
}
