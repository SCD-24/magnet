//! The in-memory [`ScratchClearStore`]: the lifecycle's default and the tests'. Mirrors the
//! Postgres rules: one clear per agent's task, a repeat kept as it was, oldest first per VM.

use std::sync::{Mutex, MutexGuard};

use async_trait::async_trait;

use crate::store::{ScratchClear, ScratchClearStore, StoreError};

/// The in-memory [`ScratchClearStore`]; clears in the order they were queued.
#[derive(Debug, Default)]
pub struct MemScratchClears {
    clears: Mutex<Vec<ScratchClear>>,
}

impl MemScratchClears {
    /// Empty.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn clears(&self) -> Result<MutexGuard<'_, Vec<ScratchClear>>, StoreError> {
        self.clears
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))
    }

    /// Every owed clear, in the order queued.
    #[must_use]
    pub fn rows(&self) -> Vec<ScratchClear> {
        self.clears
            .lock()
            .map_or_else(|_| Vec::new(), |c| c.clone())
    }
}

#[async_trait]
impl ScratchClearStore for MemScratchClears {
    async fn queue_scratch_clear(&self, clear: &ScratchClear) -> Result<(), StoreError> {
        let mut clears = self.clears()?;
        let owed = |c: &ScratchClear| c.agent_id == clear.agent_id && c.task_id == clear.task_id;
        if !clears.iter().any(owed) {
            clears.push(clear.clone());
        }
        Ok(())
    }

    async fn pending_scratch_clears(
        &self,
        user_id: &str,
        vm_id: &str,
        limit: i64,
    ) -> Result<Vec<ScratchClear>, StoreError> {
        let clears = self.clears()?;
        let of_vm = clears
            .iter()
            .filter(|c| c.user_id == user_id && c.vm_id == vm_id);
        let limit = usize::try_from(limit).unwrap_or(0);
        Ok(of_vm.take(limit).cloned().collect())
    }

    async fn remove_scratch_clear(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<(), StoreError> {
        let mut clears = self.clears()?;
        clears
            .retain(|c| !(c.user_id == user_id && c.agent_id == agent_id && c.task_id == task_id));
        Ok(())
    }
}
