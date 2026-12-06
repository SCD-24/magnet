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

/// What one [`AgentRows::release_folder_batch`] call did (counts only, never a path or key).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FolderBatch {
    /// Rows of the agent's folder that were deleted.
    pub files: usize,
    /// Distinct object keys that now have a release row.
    pub keys: usize,
    /// Distinct keys left without a release row because they lie outside the user's own prefix.
    pub skipped: usize,
}

impl FolderBatch {
    /// This batch's counts added to `other`'s.
    #[must_use]
    pub fn plus(self, other: Self) -> Self {
        Self {
            files: self.files + other.files,
            keys: self.keys + other.keys,
            skipped: self.skipped + other.skipped,
        }
    }
}

/// Desktop and control-lock rows by agent, and the files in the agent's own shared folder. Every call but `agents_with_rows` runs under the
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

    /// Releases up to `limit` files of `agent_id`'s own shared folder (`agents/<agent_id>/…`,
    /// and a bare `agents/<agent_id>` row) in one transaction under the user's `lock_user` lock:
    /// deletes the rows (the change feed and the retrieval index forget them), records a
    /// release row (the normal 7-day window) for each distinct object key under the user's own
    /// prefix, and appends one `shared_file.agent_folder_released` event with counts when any
    /// row went. Never calls the object store. An empty batch means nothing is left. A malformed
    /// `agent_id` is refused before any query.
    async fn release_folder_batch(
        &self,
        user_id: &str,
        agent_id: &str,
        limit: i64,
    ) -> Result<FolderBatch, StoreError>;

    /// Up to `limit` agents that still have a shared file under `agents/<agent>/` (or a bare
    /// `agents/<agent>` row) and were permanently deleted (an `agent.deleted` event exists),
    /// across users, ordered by user then agent and strictly after `after` (`None`: from the
    /// start). A folder named for any other ulid is never listed: a user can create one. The
    /// reconcile releases these folders (a write after the delete, or an agent purged before
    /// the folder release existed) once `agent_exists` agrees the agent is gone.
    async fn agents_with_folders(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError>;
}
