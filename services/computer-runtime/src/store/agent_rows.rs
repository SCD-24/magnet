//! The rows an agent holds on VMs it does not own: its `computer.desktop` rows and its
//! `computer.control_lock` row. A deleted agent's rows are released ([`crate::release`]).

use async_trait::async_trait;

use super::{DesktopRow, StoreError};

/// One agent of one user, as found by [`AgentRows::agents_with_rows`].
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct AgentRef {
    /// Owning user.
    pub user_id: String,
    /// The agent.
    pub agent_id: String,
}

/// Desktop and control-lock rows by agent. Every call but `agents_with_rows` runs under the
/// user's tenant.
#[async_trait]
pub trait AgentRows: Send + Sync {
    /// Every `computer.desktop` row of `agent_id`, on any VM of `user_id`.
    async fn agent_desktops(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<DesktopRow>, StoreError>;

    /// Deletes `desktop`'s row, so its display is free again; `false` when it was already gone.
    async fn delete_desktop(&self, desktop: &DesktopRow) -> Result<bool, StoreError>;

    /// Deletes the `computer.control_lock` row of `agent_id`; `false` when there was none.
    async fn delete_control_lock(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    /// Whether `registry.agent` still has `agent_id` owned by `user_id`. An archived agent
    /// still exists; only a purged (permanently deleted) one is gone.
    async fn agent_exists(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    /// Up to `limit` agents with a desktop or control-lock row, across users, ordered by user
    /// then agent and strictly after `after` (`None`: from the start).
    async fn agents_with_rows(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError>;
}
