//! User rule loading.

use serde_json::Value;
use sqlx::Row;

use super::{Store, Tx};
use crate::eval::{Rule, RuleMode, Scope};

fn scope_of(s: &str) -> Scope {
    match s {
        "tool" => Scope::Tool,
        "agent" => Scope::Agent,
        _ => Scope::User,
    }
}

fn mode_of(s: &str) -> RuleMode {
    match s {
        "allow" => RuleMode::Allow,
        "ask" => RuleMode::Ask,
        _ => RuleMode::Deny,
    }
}

impl Store {
    /// Loads all of the user's rules (expired ones flagged, not dropped).
    pub async fn load_rules(&self, user_id: &str) -> Result<Vec<Rule>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows = sqlx::query(
            "SELECT scope, scope_ref, conditions, mode, always_ask, \
             (expires_at IS NOT NULL AND expires_at <= now()) AS expired \
             FROM policy.policy_rule",
        )
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        rows.iter()
            .map(|r| {
                Ok(Rule {
                    scope: scope_of(&r.try_get::<String, _>("scope")?),
                    scope_ref: r.try_get("scope_ref")?,
                    conditions: r.try_get::<Value, _>("conditions")?,
                    mode: mode_of(&r.try_get::<String, _>("mode")?),
                    always_ask: r.try_get("always_ask")?,
                    expired: r.try_get("expired")?,
                })
            })
            .collect()
    }
}

/// A standing rule created from an approval.
#[derive(Debug, Clone, Copy)]
pub struct NewRule<'a> {
    /// Rule id (used only when no rule exists for the approval yet).
    pub id: &'a str,
    /// Owning user.
    pub user_id: &'a str,
    /// Agent the rule is scoped to (the approval's agent).
    pub agent_id: &'a str,
    /// Match conditions.
    pub conditions: &'a Value,
    /// The approval this rule was converted from.
    pub approval_id: &'a str,
}

/// Takes a transaction lock on the (user, agent, conditions) shape and returns the id of an
/// existing `allow` rule with that shape, so identical always-allow rules are not inserted twice.
async fn existing_allow_rule(tx: &mut Tx, r: &NewRule<'_>) -> Result<Option<String>, sqlx::Error> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text || '|' || $2::text || '|' || \
         $3::jsonb::text, 1))",
    )
    .bind(r.user_id)
    .bind(r.agent_id)
    .bind(r.conditions)
    .execute(&mut **tx)
    .await?;
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT id::text FROM policy.policy_rule WHERE user_id = $1::text AND scope = 'agent' \
         AND scope_ref = $2 AND conditions = $3 AND mode = 'allow' AND always_ask = false \
         AND expires_at IS NULL LIMIT 1",
    )
    .bind(r.user_id)
    .bind(r.agent_id)
    .bind(r.conditions)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(id,)| id))
}

/// Creates an `allow` rule for the approval, or returns the one already created for it.
/// An identical `allow` rule for the same user, agent and conditions is reused, not duplicated.
pub async fn insert_rule_from_approval(
    tx: &mut Tx,
    r: &NewRule<'_>,
) -> Result<String, sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))")
        .bind(r.approval_id)
        .execute(&mut **tx)
        .await?;
    let existing: Option<(String,)> = sqlx::query_as(
        "SELECT id::text FROM policy.policy_rule WHERE created_from_approval_id = $1::text",
    )
    .bind(r.approval_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((id,)) = existing {
        return Ok(id);
    }
    if let Some(id) = existing_allow_rule(tx, r).await? {
        return Ok(id);
    }
    sqlx::query(
        "INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, \
         always_ask, created_from_approval_id) VALUES ($1::text, $2::text, 'agent', $3, $4, \
         'allow', false, $5::text)",
    )
    .bind(r.id)
    .bind(r.user_id)
    .bind(r.agent_id)
    .bind(r.conditions)
    .bind(r.approval_id)
    .execute(&mut **tx)
    .await?;
    Ok(r.id.to_string())
}
