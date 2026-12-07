//! The task scratch clears owed to VMs that were not RUNNING when a task ended
//! (`computer.scratch_clear_pending`, migration 0318): kept until the VM's daemon confirms the
//! folder is gone. A VM's rows go with the VM.

use async_trait::async_trait;

use super::StoreError;

/// One owed clear: remove `~/scratch/<task_id>` of `agent_id` on the VM `vm_id`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ScratchClear {
    /// Owning user.
    pub user_id: String,
    /// The VM the agent's scratch lives on.
    pub vm_id: String,
    /// The agent whose home holds the folder.
    pub agent_id: String,
    /// The task the folder belongs to.
    pub task_id: String,
}

/// Owed scratch clears. Every call runs under the user's tenant scope.
#[async_trait]
pub trait ScratchClearStore: Send + Sync {
    /// Records `clear`. Idempotent: an agent's task is owed once, and a row already kept for it
    /// (on any VM) stays as it is.
    async fn queue_scratch_clear(&self, clear: &ScratchClear) -> Result<(), StoreError>;

    /// Up to `limit` clears owed to the VM `vm_id` of `user_id`, oldest first.
    async fn pending_scratch_clears(
        &self,
        user_id: &str,
        vm_id: &str,
        limit: i64,
    ) -> Result<Vec<ScratchClear>, StoreError>;

    /// Forgets the clear of `agent_id`'s task `task_id`; a no-op when there is none.
    async fn remove_scratch_clear(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<(), StoreError>;
}
