//! Per-agent computer settings: the Computer Runtime owns them (`computer.agent_settings`) and
//! resolves from them which VM hosts an agent's desktop. Callers never choose a VM kind.

use async_trait::async_trait;
use tonic::Status;

use crate::machine::VmKind;
use crate::size::{SizeFailure, SizeRequest};
use crate::store::{StoreError, VmKey};

/// Event appended with every settings change.
pub const EVENT_TYPE: &str = "computer.settings_changed";

/// The settings of one agent's computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    /// The agent works in an isolated VM of its own instead of the user's shared VM.
    pub isolated: bool,
    /// An isolated VM mounts the user's /shared folder (a shared VM always has it).
    pub shared_enabled: bool,
    /// The agent may run `exec_root` actions (commands as root in its VM).
    pub root_enabled: bool,
    /// Optimistic-concurrency version; 0 while nothing was ever saved.
    pub version: i32,
    /// The size of an isolated VM. A shared VM always uses the defaults. CPU and memory apply at
    /// the next cold boot only; nothing resets a VM because this changed.
    pub size: SizeRequest,
    /// Why the last cold boot at `size` failed. While set, boots fall back
    /// ([`crate::size::boot_size`]). Saving a new size or asking for a restart clears it.
    pub size_failure: Option<SizeFailure>,
}

impl Settings {
    /// What an agent that never saved any settings has: the shared VM, version 0.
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

/// Where a desktop lives: the VM to address and the settings that decided it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placement {
    /// The VM that hosts the agent's desktop.
    pub key: VmKey,
    /// The settings it was resolved from.
    pub settings: Settings,
}

impl Placement {
    /// Resolves the placement of `agent_id` of `user_id` from its `settings`: the user's shared
    /// VM unless the agent is isolated.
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

/// The key of `user_id`'s shared VM, the one VM every non-isolated agent of the user shares.
#[must_use]
pub fn shared_vm(user_id: &str) -> VmKey {
    VmKey {
        user_id: user_id.to_string(),
        kind: VmKind::Shared,
        agent_id: None,
    }
}

/// A requested settings change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Change {
    /// The new `isolated`.
    pub isolated: bool,
    /// The new `shared_enabled`.
    pub shared_enabled: bool,
    /// The new `root_enabled`.
    pub root_enabled: bool,
    /// The version the caller saw: 0 creates, `n` replaces only version `n`.
    pub expected_version: i32,
    /// The new size; an unset value is cleared.
    pub size: SizeRequest,
}

/// One `computer.settings_changed` event, as appended with every saved change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsChange {
    /// Owning user.
    pub user_id: String,
    /// The agent whose settings changed.
    pub agent_id: String,
    /// The saved settings (with the new version).
    pub settings: Settings,
    /// Unix seconds.
    pub at: i64,
}

/// Settings persistence. A save also appends one `computer.settings_changed` event in the same
/// transaction.
#[async_trait]
pub trait SettingsStore: Send + Sync {
    /// The settings of `agent_id`; [`Settings::DEFAULT`] when none were saved.
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<Settings, StoreError>;

    /// Saves `change`. `Ok(None)` when `change.expected_version` is stale (nothing changed).
    /// `AgentNotOwned` when the user does not own the agent.
    async fn save(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
        now: i64,
    ) -> Result<Option<Settings>, StoreError>;

    /// Records why a cold boot at the stored size failed (`None` clears it), without a new version
    /// or event, as the user changed nothing. A no-op when the agent saved no settings.
    async fn set_size_failure(
        &self,
        user_id: &str,
        agent_id: &str,
        failure: Option<SizeFailure>,
    ) -> Result<(), StoreError>;

    /// The agents of `user_id` whose saved settings place them on the shared VM
    /// (`isolated = false`) and enable root, in id order, whether or not they are on it yet.
    async fn shared_root_agents(&self, user_id: &str) -> Result<Vec<String>, StoreError>;
}

/// The status of a stale `expected_version`.
#[must_use]
pub fn version_conflict() -> Status {
    Status::aborted("version_conflict")
}

/// A process-local store that owns every agent, used as the lifecycle's default.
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

/// [`SettingsStore::shared_root_agents`] over the settings map of an in-memory store.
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

/// The compare-and-set shared by the in-memory stores.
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
