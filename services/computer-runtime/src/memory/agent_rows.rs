//! `AgentRows` over the in-memory desktops and control locks of [`MemStore`]. The control locks
//! here are only the rows tests declare with [`MemStore::add_control_lock`]; the lifecycle's own
//! in-memory lock service (`control::MemLockStore`) is separate.

use std::collections::BTreeSet;

use async_trait::async_trait;

use crate::shared::key_belongs_to;
use crate::store::{AgentRef, AgentRows, DesktopRow, FolderBatch, StoreError};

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

    /// Declares a shared file of `user_id` at `path` whose bytes are `object_key` (test setup for
    /// [`AgentRows::release_folder_batch`]).
    pub fn add_folder_file(&self, user_id: &str, path: &str, object_key: &str) {
        let row = (
            user_id.to_string(),
            path.to_string(),
            object_key.to_string(),
        );
        self.0.lock().unwrap().folder_files.push(row);
    }

    /// The paths of `user_id`'s shared files, sorted.
    #[must_use]
    pub fn folder_paths(&self, user_id: &str) -> Vec<String> {
        let g = self.0.lock().unwrap();
        let mut paths: Vec<String> = (g.folder_files.iter())
            .filter(|(u, _, _)| u == user_id)
            .map(|(_, p, _)| p.clone())
            .collect();
        paths.sort();
        paths
    }

    /// The object keys `user_id` released so far, sorted.
    #[must_use]
    pub fn folder_releases(&self, user_id: &str) -> Vec<String> {
        let g = self.0.lock().unwrap();
        let keys = g.folder_releases.iter().filter(|(u, _)| u == user_id);
        keys.map(|(_, k)| k.clone()).collect()
    }

    /// The counts of every folder release batch that deleted something, in order.
    #[must_use]
    pub fn folder_events(&self) -> Vec<(String, String, FolderBatch)> {
        self.0.lock().unwrap().folder_events.clone()
    }

    /// Makes every folder release batch after the next `ok` ones fail (test hook; `None` clears).
    pub fn fail_folder_release_after(&self, ok: Option<usize>) {
        self.0.lock().unwrap().folder_ok_left = ok;
    }

    /// Forgets that `user_id` owns `agent_id` and records the `agent.deleted` evidence, as a
    /// permanent delete in the registry does.
    pub fn remove_agent(&self, user_id: &str, agent_id: &str) {
        let pair = (user_id.to_string(), agent_id.to_string());
        let mut g = self.0.lock().unwrap();
        g.agents.remove(&pair);
        g.purged_agents.insert(pair);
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

    async fn release_folder_batch(
        &self,
        user_id: &str,
        agent_id: &str,
        limit: i64,
    ) -> Result<FolderBatch, StoreError> {
        if !service_kit::mtls::is_ulid(agent_id) {
            return Err(StoreError::Backend("agent id is not a ULID".into()));
        }
        let mut g = self.0.lock().unwrap();
        match g.folder_ok_left {
            Some(0) => return Err(StoreError::Backend("injected failure".into())),
            Some(n) => g.folder_ok_left = Some(n - 1),
            None => {}
        }
        let (folder, bare) = (format!("agents/{agent_id}/"), format!("agents/{agent_id}"));
        let mut mine: Vec<(String, String)> = (g.folder_files.iter())
            .filter(|(u, p, _)| u == user_id && (p.starts_with(&folder) || *p == bare))
            .map(|(_, p, k)| (p.clone(), k.clone()))
            .collect();
        mine.sort();
        mine.truncate(usize::try_from(limit).unwrap_or(0));
        let gone: BTreeSet<&String> = mine.iter().map(|(p, _)| p).collect();
        let keys: BTreeSet<String> = mine.iter().map(|(_, k)| k.clone()).collect();
        let (own, other): (Vec<_>, Vec<_>) = keys.iter().partition(|k| key_belongs_to(user_id, k));
        let batch = FolderBatch {
            files: mine.len(),
            keys: own.len(),
            skipped: other.len(),
        };
        let released: Vec<(String, String)> = (own.iter())
            .map(|k| (user_id.to_string(), (*k).clone()))
            .collect();
        g.folder_files
            .retain(|(u, p, _)| !(u == user_id && gone.contains(p)));
        g.folder_releases.extend(released);
        if batch.files > 0 {
            let event = (user_id.to_string(), agent_id.to_string(), batch);
            g.folder_events.push(event);
        }
        Ok(batch)
    }

    async fn agents_with_folders(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError> {
        let g = self.0.lock().unwrap();
        let ulid = |s: &str| service_kit::mtls::is_ulid(s);
        let found = g.folder_files.iter().filter_map(|(u, p, _)| {
            let rest = p.strip_prefix("agents/")?;
            let agent = rest.split('/').next().filter(|a| ulid(a))?;
            // Only an agent that was permanently deleted: a folder for any other ulid is a
            // user's own files.
            g.purged_agents
                .contains(&(u.clone(), agent.to_string()))
                .then_some(())?;
            Some(AgentRef {
                user_id: u.clone(),
                agent_id: agent.to_string(),
            })
        });
        let all: BTreeSet<AgentRef> = found.collect();
        let after_start = all.into_iter().filter(|r| after.is_none_or(|a| r > a));
        Ok(after_start
            .take(usize::try_from(limit).unwrap_or(0))
            .collect())
    }
}
