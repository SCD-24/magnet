use async_trait::async_trait;
use tonic::Status;

use crate::machine::VmKind;
use crate::size::{SizeFailure, SizeRequest};
use crate::store::{StoreError, VmKey};

pub const EVENT_TYPE: &str = "computer.settings_changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub isolated: bool,
    pub shared_enabled: bool,
    pub root_enabled: bool,
    pub version: i32,
    pub size: SizeRequest,
    pub size_failure: Option<SizeFailure>,
}

impl Settings {
    pub const DEFAULT: Self = Self {
        isolated: false,
        shared_enabled: false,
        root_enabled: false,
        version: 0,
        size: SizeRequest {
            vcpus: None,
            mem_mib: None,
            workspace_gib: None,
        },
        size_failure: None,
    };
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placement {
    pub key: VmKey,
    pub settings: Settings,
}

impl Placement {
    #[must_use]
    pub fn resolve(user_id: &str, agent_id: &str, settings: Settings) -> Self {
        let key = if settings.isolated {
            VmKey {
                user_id: user_id.to_string(),
                kind: VmKind::Isolated,
                agent_id: Some(agent_id.to_string()),
            }
        } else {
            shared_vm(user_id)
        };
        Self { key, settings }
    }
}

#[must_use]
pub fn shared_vm(user_id: &str) -> VmKey {
    VmKey {
        user_id: user_id.to_string(),
        kind: VmKind::Shared,
        agent_id: None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Change {
    pub isolated: bool,
    pub shared_enabled: bool,
    pub root_enabled: bool,
    pub expected_version: i32,
    pub size: SizeRequest,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsChange {
    pub user_id: String,
    pub agent_id: String,
    pub settings: Settings,
    pub at: i64,
}

#[async_trait]
pub trait SettingsStore: Send + Sync {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError>;

    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        now: i64,
    ) -> Result<Option<Settings>, StoreError>;

    async fn set_size_failure(
        &self,
        user_id: &str,
        agent_id: &str,
        failure: Option<SizeFailure>,
    ) -> Result<(), StoreError>;

    async fn shared_root_agents(&self, user_id: &str) -> Result<Vec<String>, StoreError>;
}

#[must_use]
pub fn version_conflict() -> Status {
    Status::aborted("version_conflict")
}

#[derive(Default)]
pub struct MemSettings(std::sync::Mutex<std::collections::HashMap<(String, String), Settings>>);

#[async_trait]
impl SettingsStore for MemSettings {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError> {
        let g = self
            .0
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))?;
        Ok(g.get(&(user_id.to_string(), agent_id.to_string()))
            .copied()
            .unwrap_or(Settings::DEFAULT))
    }

    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        _now: i64,
    ) -> Result<Option<Settings>, StoreError> {
        let mut g = self
            .0
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))?;
        Ok(apply(&mut g, user_id, agent_id, *change))
    }

    async fn set_size_failure(
        &self,
        user_id: &str,
        agent_id: &str,
        failure: Option<SizeFailure>,
    ) -> Result<(), StoreError> {
        let mut g = self
            .0
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))?;
        let key = (user_id.to_string(), agent_id.to_string());
        if let Some(settings) = g.get_mut(&key) {
            settings.size_failure = failure;
        }
        Ok(())
    }

    async fn shared_root_agents(&self, user_id: &str) -> Result<Vec<String>, StoreError> {
        let g = self
            .0
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))?;
        Ok(shared_root_agents_of(&g, user_id))
    }
}

pub(crate) fn shared_root_agents_of(
    map: &std::collections::HashMap<(String, String), Settings>,
    user_id: &str,
) -> Vec<String> {
    let mut agents: Vec<String> = map
        .iter()
        .filter(|((user, _), s)| user == user_id && !s.isolated && s.root_enabled)
        .map(|((_, agent), _)| agent.clone())
        .collect();
    agents.sort();
    agents
}

pub(crate) fn apply(
    map: &mut std::collections::HashMap<(String, String), Settings>,
    user_id: &str,
    agent_id: &str,
    change: Change,
) -> Option<Settings> {
    let key = (user_id.to_string(), agent_id.to_string());
    let held = map.get(&key).copied().unwrap_or(Settings::DEFAULT);
    if held.version != change.expected_version {
        return None;
    }
    let saved = Settings {
        isolated: change.isolated,
        shared_enabled: change.shared_enabled,
        root_enabled: change.root_enabled,
        version: held.version + 1,
        size: change.size,
        size_failure: held.size_failure.filter(|_| held.size == change.size),
    };
    map.insert(key, saved);
    Some(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    #[test]
    fn default_settings_resolve_to_the_shared_vm() {
        let p = Placement::resolve(USER, AGENT, Settings::DEFAULT);
        assert_eq!(p.key.kind, VmKind::Shared);
        assert_eq!(p.key.agent_id, None);
    }

    #[test]
    fn isolated_settings_resolve_to_the_agents_own_vm() {
        let s = Settings {
            isolated: true,
            shared_enabled: false,
            version: 3,
            ..Settings::DEFAULT
        };
        let p = Placement::resolve(USER, AGENT, s);
        assert_eq!(p.key.kind, VmKind::Isolated);
        assert_eq!(p.key.agent_id.as_deref(), Some(AGENT));
    }

    #[tokio::test]
    async fn saves_are_compare_and_set_on_the_version() {
        let store = MemSettings::default();
        let change = |expected_version| Change {
            isolated: true,
            shared_enabled: true,
            expected_version,
            ..Change::default()
        };
        assert_eq!(store.get(USER, AGENT).await.unwrap(), Settings::DEFAULT);
        let first = store
            .save(USER, AGENT, &change(0), 1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.version, 1);
        assert_eq!(store.save(USER, AGENT, &change(0), 2).await.unwrap(), None);
        let second = store
            .save(USER, AGENT, &change(1), 3)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(second.version, 2);
        assert_eq!(store.get(USER, AGENT).await.unwrap(), second);
    }

    #[tokio::test]
    async fn root_enabled_defaults_off_and_each_save_replaces_it() {
        let store = MemSettings::default();
        assert!(!store.get(USER, AGENT).await.unwrap().root_enabled);
        let change = |root_enabled, expected_version| Change {
            root_enabled,
            expected_version,
            ..Change::default()
        };
        let on = store.save(USER, AGENT, &change(true, 0), 1).await.unwrap();
        assert!(on.unwrap().root_enabled);
        let off = store.save(USER, AGENT, &change(false, 1), 2).await.unwrap();
        assert!(!off.unwrap().root_enabled);
        assert!(!store.get(USER, AGENT).await.unwrap().root_enabled);
    }

    #[tokio::test]
    async fn shared_root_agents_are_the_users_shared_agents_with_root() {
        const ISOLATED: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
        const NO_ROOT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
        const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
        let store = MemSettings::default();
        let save = |user, agent, isolated, root_enabled| {
            let change = Change {
                isolated,
                root_enabled,
                ..Change::default()
            };
            let store = &store;
            async move { store.save(user, agent, &change, 1).await.unwrap() }
        };
        save(USER, AGENT, false, true).await;
        save(USER, ISOLATED, true, true).await;
        save(USER, NO_ROOT, false, false).await;
        save(OTHER_USER, AGENT, false, true).await;
        assert_eq!(store.shared_root_agents(USER).await.unwrap(), [AGENT]);
    }
}
