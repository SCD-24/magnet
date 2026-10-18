//! In-memory `VmStore` used by unit tests and by anything that needs the lifecycle without a
//! database. Mirrors the Postgres rules: one shared VM per user, one isolated VM per agent,
//! optimistic versioning and one event per state change.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use async_trait::async_trait;

use crate::machine::{VmKind, VmState};
use crate::settings::{apply, Change, Settings, SettingsChange, SettingsStore};
use crate::store::{
    DesktopRow, DesktopState, IdleVm, NewVm, StateChange, StoreError, VmKey, VmRow, VmStore,
};

#[derive(Default)]
struct Inner {
    rows: Vec<VmRow>,
    events: Vec<StateChange>,
    desktops: Vec<DesktopRow>,
    /// `(user_id, agent_id)` pairs that exist; an isolated VM needs its pair here.
    agents: HashSet<(String, String)>,
    settings: HashMap<(String, String), Settings>,
    settings_events: Vec<SettingsChange>,
}

/// A process-local store.
#[derive(Default)]
pub struct MemStore(Mutex<Inner>);

impl MemStore {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Declares that `user_id` owns `agent_id`, so an isolated VM may be created for it.
    pub fn add_agent(&self, user_id: &str, agent_id: &str) {
        self.0
            .lock()
            .unwrap()
            .agents
            .insert((user_id.to_string(), agent_id.to_string()));
    }

    /// Every event appended so far, in order.
    #[must_use]
    pub fn events(&self) -> Vec<StateChange> {
        self.0.lock().unwrap().events.clone()
    }

    /// Every `computer.settings_changed` event appended so far, in order.
    #[must_use]
    pub fn settings_events(&self) -> Vec<SettingsChange> {
        self.0.lock().unwrap().settings_events.clone()
    }

    /// Every stored VM.
    #[must_use]
    pub fn rows(&self) -> Vec<VmRow> {
        self.0.lock().unwrap().rows.clone()
    }

    /// Every stored desktop.
    #[must_use]
    pub fn desktops(&self) -> Vec<DesktopRow> {
        self.0.lock().unwrap().desktops.clone()
    }

    /// Overwrites a stored VM's `last_active_at` (test setup).
    pub fn set_last_active(&self, id: &str, at: i64) {
        for r in &mut self.0.lock().unwrap().rows {
            if r.id == id {
                r.last_active_at = at;
            }
        }
    }
}

fn matches(r: &VmRow, key: &VmKey) -> bool {
    r.user_id == key.user_id && r.kind == key.kind && r.agent_id == key.agent_id
}

#[async_trait]
impl VmStore for MemStore {
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.rows.iter().find(|r| matches(r, key)).cloned())
    }

    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.rows
            .iter()
            .find(|r| r.id == id && r.user_id == user_id)
            .cloned())
    }

    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        if new.key.kind == VmKind::Isolated {
            let agent = new.key.agent_id.clone().unwrap_or_default();
            if !g.agents.contains(&(new.key.user_id.clone(), agent)) {
                return Err(StoreError::AgentNotOwned);
            }
        }
        if g.rows.iter().any(|r| matches(r, &new.key)) {
            return Ok(None);
        }
        let row = VmRow {
            id: new.id.clone(),
            user_id: new.key.user_id.clone(),
            kind: new.key.kind,
            agent_id: new.key.agent_id.clone(),
            state: VmState::Starting,
            shared_enabled: false,
            image_version: new.image_version.clone(),
            last_active_at: now,
            version: 1,
        };
        g.events.push(StateChange {
            vm_id: row.id.clone(),
            user_id: row.user_id.clone(),
            agent_id: row.agent_id.clone(),
            from: None,
            to: VmState::Starting,
            reason: "create".into(),
            at: now,
        });
        g.rows.push(row.clone());
        Ok(Some(row))
    }

    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)
        else {
            return Ok(None);
        };
        let from = stored.state;
        stored.state = to;
        stored.version += 1;
        if active {
            stored.last_active_at = now;
        }
        let updated = stored.clone();
        g.events.push(StateChange {
            vm_id: updated.id.clone(),
            user_id: updated.user_id.clone(),
            agent_id: updated.agent_id.clone(),
            from: Some(from),
            to,
            reason: reason.to_string(),
            at: now,
        });
        Ok(Some(updated))
    }

    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        Ok(SettingsStore::get(self, user_id, agent_id)
            .await?
            .shared_enabled)
    }

    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        _now: i64,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)
        else {
            return Ok(None);
        };
        stored.shared_enabled = enabled;
        stored.version += 1;
        Ok(Some(stored.clone()))
    }

    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError> {
        for r in &mut self.0.lock().unwrap().rows {
            if r.id == row.id && r.user_id == row.user_id {
                r.last_active_at = now;
            }
        }
        Ok(())
    }

    async fn open_desktop(&self, vm: &VmRow, agent_id: &str) -> Result<DesktopRow, StoreError> {
        let mut g = self.0.lock().unwrap();
        if !g
            .agents
            .contains(&(vm.user_id.clone(), agent_id.to_string()))
        {
            return Err(StoreError::AgentNotOwned);
        }
        if let Some(d) = g
            .desktops
            .iter_mut()
            .find(|d| d.vm_id == vm.id && d.agent_id == agent_id)
        {
            d.state = DesktopState::Active;
            return Ok(d.clone());
        }
        let display = (1..=i32::MAX)
            .find(|n| {
                !g.desktops
                    .iter()
                    .any(|d| d.vm_id == vm.id && d.display == *n)
            })
            .unwrap_or(1);
        let row = DesktopRow {
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            user_id: vm.user_id.clone(),
            display,
            state: DesktopState::Active,
        };
        g.desktops.push(row.clone());
        Ok(row)
    }

    async fn desktop(&self, vm: &VmRow, agent_id: &str) -> Result<Option<DesktopRow>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.desktops
            .iter()
            .find(|d| d.vm_id == vm.id && d.agent_id == agent_id)
            .cloned())
    }

    async fn set_desktop_state(
        &self,
        vm: &VmRow,
        agent_id: &str,
        state: DesktopState,
    ) -> Result<(), StoreError> {
        for d in &mut self.0.lock().unwrap().desktops {
            if d.vm_id == vm.id && d.agent_id == agent_id {
                d.state = state;
            }
        }
        Ok(())
    }

    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError> {
        let g = self.0.lock().unwrap();
        let mut idle: Vec<&VmRow> = g
            .rows
            .iter()
            .filter(|r| r.state == state && r.last_active_at <= before)
            .collect();
        idle.sort_by_key(|r| r.last_active_at);
        Ok(idle
            .into_iter()
            .take(usize::try_from(limit).unwrap_or(0))
            .map(|r| IdleVm {
                id: r.id.clone(),
                user_id: r.user_id.clone(),
            })
            .collect())
    }
}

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
}
