//! `AgentRows` over the in-memory desktops and control locks of [`MemStore`]. The control locks
//! here are only the rows tests declare with [`MemStore::add_control_lock`]; the lifecycle's own
//! in-memory lock service (`control::MemLockStore`) is separate.

use std::collections::BTreeSet;

use async_trait::async_trait;

use crate::store::{AgentRef, AgentRows, DesktopRow, StoreError};

use super::MemStore;

impl MemStore {
    /// Declares a `computer.control_lock` row of `agent_id` (test setup).
    pub fn add_control_lock(&self, user_id: &str, agent_id: &str) {
        let pair = (user_id.to_string(), agent_id.to_string());
        self.0.lock().unwrap().control_locks.insert(pair);
    }

    /// Every declared control lock, as `(user_id, agent_id)`, in order.
    #[must_use]
    pub fn control_locks(&self) -> Vec<(String, String)> {
        let g = self.0.lock().unwrap();
        let locks: BTreeSet<_> = g.control_locks.iter().cloned().collect();
        locks.into_iter().collect()
    }

    /// Forgets that `user_id` owns `agent_id`, as a permanent delete in the registry does.
    pub fn remove_agent(&self, user_id: &str, agent_id: &str) {
        let pair = (user_id.to_string(), agent_id.to_string());
        self.0.lock().unwrap().agents.remove(&pair);
    }
}

#[async_trait]
impl AgentRows for MemStore {
    async fn agent_desktops(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<DesktopRow>, StoreError> {
        let g = self.0.lock().unwrap();
        let mine = g.desktops.iter();
        let mine = mine.filter(|d| d.user_id == user_id && d.agent_id == agent_id);
        Ok(mine.cloned().collect())
    }

    async fn delete_desktop(&self, desktop: &DesktopRow) -> Result<bool, StoreError> {
        let mut g = self.0.lock().unwrap();
        let before = g.desktops.len();
        g.desktops.retain(|d| {
            !(d.vm_id == desktop.vm_id
                && d.agent_id == desktop.agent_id
                && d.user_id == desktop.user_id)
        });
        Ok(g.desktops.len() < before)
    }

    async fn delete_control_lock(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        let pair = (user_id.to_string(), agent_id.to_string());
        Ok(self.0.lock().unwrap().control_locks.remove(&pair))
    }

    async fn agent_exists(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        let pair = (user_id.to_string(), agent_id.to_string());
        Ok(self.0.lock().unwrap().agents.contains(&pair))
    }

    async fn agents_with_rows(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError> {
        let g = self.0.lock().unwrap();
        let desktops = g.desktops.iter().map(|d| AgentRef {
            user_id: d.user_id.clone(),
            agent_id: d.agent_id.clone(),
        });
        let locks = g.control_locks.iter().map(|(u, a)| AgentRef {
            user_id: u.clone(),
            agent_id: a.clone(),
        });
        let all: BTreeSet<AgentRef> = desktops.chain(locks).collect();
        let after_start = all.into_iter().filter(|r| after.is_none_or(|a| r > a));
        Ok(after_start
            .take(usize::try_from(limit).unwrap_or(0))
            .collect())
    }
}
