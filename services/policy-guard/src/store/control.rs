//! Computer control lock lookup.

use super::Store;

/// Lock states in which the user, not the agent, drives the computer.
const USER_DRIVES: [&str; 2] = ["user", "handoff_pending"];

impl Store {
    /// Whether the user holds the agent's computer input lock. A missing row means the agent holds it.
    pub async fn control_held_by_user(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let state: Option<String> =
            sqlx::query_scalar("SELECT state FROM computer.control_lock WHERE agent_id::text = $1")
                .bind(agent_id)
                .fetch_optional(&mut *tx)
                .await?;
        tx.rollback().await?;
        Ok(state.is_some_and(|s| USER_DRIVES.contains(&s.as_str())))
    }
}
