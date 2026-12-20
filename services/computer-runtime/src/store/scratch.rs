use async_trait::async_trait;

use super::StoreError;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ScratchClear {
    pub user_id: String,
    pub vm_id: String,
    pub agent_id: String,
    pub task_id: String,
}

#[async_trait]
pub trait ScratchClearStore: Send + Sync {
    async fn queue_scratch_clear(&self, clear: &ScratchClear) -> Result<(), StoreError>;

    async fn pending_scratch_clears(
        &self,
        user_id: &str,
        vm_id: &str,
        limit: i64,
    ) -> Result<Vec<ScratchClear>, StoreError>;

    async fn remove_scratch_clear(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<(), StoreError>;
}
