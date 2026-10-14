//! User rule loading.

use serde_json::Value;
use sqlx::Row;

use super::Store;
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
