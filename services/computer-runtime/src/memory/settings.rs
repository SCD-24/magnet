//! `SettingsStore` over the in-memory agent settings of [`MemStore`].

use async_trait::async_trait;

use crate::settings::{
    apply, shared_root_agents_of, Change, Settings, SettingsChange, SettingsStore,
};
use crate::size::SizeFailure;
use crate::store::StoreError;

use super::MemStore;

#[async_trait]
impl SettingsStore for MemStore {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.settings
            .get(&(user_id.to_string(), agent_id.to_string()))
            .copied()
            .unwrap_or(Settings::DEFAULT))
    }

    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        now: i64,
    ) -> Result<Option<Settings>, StoreError> {
        let mut g = self.0.lock().unwrap();
        if !g
            .agents
            .contains(&(user_id.to_string(), agent_id.to_string()))
        {
            return Err(StoreError::AgentNotOwned);
        }
        let saved = apply(&mut g.settings, user_id, agent_id, *change);
        if let Some(settings) = saved {
            g.settings_events.push(SettingsChange {
                user_id: user_id.to_string(),
                agent_id: agent_id.to_string(),
                settings,
                at: now,
            });
        }
        Ok(saved)
    }

    async fn set_size_failure(
        &self,
        user_id: &str,
        agent_id: &str,
        failure: Option<SizeFailure>,
    ) -> Result<(), StoreError> {
        let mut g = self.0.lock().unwrap();
        let key = (user_id.to_string(), agent_id.to_string());
        if let Some(settings) = g.settings.get_mut(&key) {
            settings.size_failure = failure;
        }
        Ok(())
    }

    async fn shared_root_agents(&self, user_id: &str) -> Result<Vec<String>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(shared_root_agents_of(&g.settings, user_id))
    }
}
