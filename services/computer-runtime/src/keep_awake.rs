//! Keep-awake check times of background programs (migration 0137). A program started with
//! `keep_awake_minutes`, or renewed with `keep_program_awake`, has one row per VM, agent and name:
//! when its check is due (`check_at`) and when the agent was asked about it (`notified_at`, 0 while
//! not yet asked). Asking appends `computer.keep_awake_check_due` in the same transaction that sets
//! `notified_at`, so a check is asked at most once.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use crate::store::{StoreError, VmRow, VmStore};

/// Type of the event appended when a keep-awake check is due; read by agent-runtime.
pub const CHECK_DUE_EVENT: &str = "computer.keep_awake_check_due";

/// One keep-awake program of one agent on one VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepAwakeRow {
    /// The VM.
    pub vm_id: String,
    /// The agent that started the program.
    pub agent_id: String,
    /// Owning user.
    pub user_id: String,
    /// The program's name, as given to `start_program` (agent-chosen, untrusted text).
    pub name: String,
    /// The task that started or last renewed the program.
    pub task_id: String,
    /// When the check is due, in epoch seconds.
    pub check_at: i64,
    /// When the agent was asked, in epoch seconds; 0 while it was not.
    pub notified_at: i64,
}

/// Persistence of [`KeepAwakeRow`]s. Every call is scoped to the row's user.
#[async_trait]
pub trait KeepAwakeStore: Send + Sync {
    /// Inserts `row`, or replaces the row of its VM, agent and name with it.
    async fn put_keep_awake(&self, row: &KeepAwakeRow) -> Result<(), StoreError>;
    /// Removes the row of program `name` of `agent_id` on VM `vm_id`, if any.
    async fn drop_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError>;
    /// Removes every row of `agent_id` on VM `vm_id`.
    async fn drop_agent_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
    ) -> Result<(), StoreError>;
    /// Removes every row on `vm`; a no-op once the stored VM's version is no longer `vm.version`,
    /// as for [`crate::programs::ProgramStore::clear_vm`].
    async fn clear_vm_keep_awake(&self, vm: &VmRow) -> Result<(), StoreError>;
    /// The rows on `vm`, ordered by agent then name.
    async fn keep_awake_rows(&self, vm: &VmRow) -> Result<Vec<KeepAwakeRow>, StoreError>;
    /// In one transaction: sets `notified_at = now` on `row` while it is still unasked and still
    /// due at `row.check_at`, and when it was, appends [`CHECK_DUE_EVENT`]. Answers whether the
    /// event was appended; nothing changes on an error.
    async fn mark_check_due(&self, row: &KeepAwakeRow, now: i64) -> Result<bool, StoreError>;
}

type Key = (String, String, String);

#[derive(Debug, Default)]
struct MemState {
    rows: BTreeMap<Key, KeepAwakeRow>,
    events: Vec<KeepAwakeRow>,
    writes_fail: bool,
    rows_fail: bool,
    events_fail: bool,
}

/// The in-memory [`KeepAwakeStore`]: the lifecycle's default and the tests'.
pub struct MemKeepAwake {
    state: Mutex<MemState>,
    /// Where [`KeepAwakeStore::clear_vm_keep_awake`] reads the stored VM's version.
    vms: Arc<dyn VmStore>,
}

fn key_of(vm_id: &str, agent_id: &str, name: &str) -> Key {
    (vm_id.to_owned(), agent_id.to_owned(), name.to_owned())
}

fn down(what: &str) -> StoreError {
    StoreError::Backend(format!("{what} unavailable"))
}

impl MemKeepAwake {
    /// Empty, judging [`KeepAwakeStore::clear_vm_keep_awake`] by the VMs of `vms`.
    #[must_use]
    pub fn new(vms: Arc<dyn VmStore>) -> Self {
        Self {
            state: Mutex::default(),
            vms,
        }
    }

    fn state(&self) -> Result<std::sync::MutexGuard<'_, MemState>, StoreError> {
        self.state
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))
    }

    fn set(&self, change: impl FnOnce(&mut MemState)) {
        if let Ok(mut s) = self.state.lock() {
            change(&mut s);
        }
    }

    /// Makes every put and drop fail, or not.
    pub fn fail_writes(&self, fail: bool) {
        self.set(|s| s.writes_fail = fail);
    }

    /// Makes reading the rows on a VM fail, or not.
    pub fn fail_rows(&self, fail: bool) {
        self.set(|s| s.rows_fail = fail);
    }

    /// Makes [`KeepAwakeStore::mark_check_due`] fail, or not.
    pub fn fail_events(&self, fail: bool) {
        self.set(|s| s.events_fail = fail);
    }

    /// Every row, ordered by VM, agent and name.
    #[must_use]
    pub fn rows(&self) -> Vec<KeepAwakeRow> {
        self.state
            .lock()
            .map(|s| s.rows.values().cloned().collect())
            .unwrap_or_default()
    }

    /// The rows a check-due event was appended for, as they were asked, in order.
    #[must_use]
    pub fn events(&self) -> Vec<KeepAwakeRow> {
        self.state
            .lock()
            .map(|s| s.events.clone())
            .unwrap_or_default()
    }

    /// Runs `change` on the rows unless writes fail.
    fn write(
        &self,
        change: impl FnOnce(&mut BTreeMap<Key, KeepAwakeRow>),
    ) -> Result<(), StoreError> {
        let mut s = self.state()?;
        if s.writes_fail {
            return Err(down("keep-awake writes"));
        }
        change(&mut s.rows);
        Ok(())
    }
}

#[async_trait]
impl KeepAwakeStore for MemKeepAwake {
    async fn put_keep_awake(&self, row: &KeepAwakeRow) -> Result<(), StoreError> {
        let key = key_of(&row.vm_id, &row.agent_id, &row.name);
        self.write(|rows| {
            rows.insert(key, row.clone());
        })
    }

    async fn drop_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError> {
        let key = key_of(vm_id, agent_id, name);
        self.write(|rows| {
            if rows.get(&key).is_some_and(|r| r.user_id == user_id) {
                rows.remove(&key);
            }
        })
    }

    async fn drop_agent_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
    ) -> Result<(), StoreError> {
        self.write(|rows| {
            rows.retain(|_, r| {
                !(r.user_id == user_id && r.vm_id == vm_id && r.agent_id == agent_id)
            });
        })
    }

    async fn clear_vm_keep_awake(&self, vm: &VmRow) -> Result<(), StoreError> {
        let stored = self.vms.get_by_id(&vm.user_id, &vm.id).await?;
        if stored.is_none_or(|row| row.version != vm.version) {
            return Ok(());
        }
        self.write(|rows| rows.retain(|_, r| !(r.user_id == vm.user_id && r.vm_id == vm.id)))
    }

    async fn keep_awake_rows(&self, vm: &VmRow) -> Result<Vec<KeepAwakeRow>, StoreError> {
        let s = self.state()?;
        if s.rows_fail {
            return Err(down("keep-awake rows"));
        }
        let on_vm = s.rows.values();
        let on_vm = on_vm.filter(|r| r.vm_id == vm.id && r.user_id == vm.user_id);
        Ok(on_vm.cloned().collect())
    }

    async fn mark_check_due(&self, row: &KeepAwakeRow, now: i64) -> Result<bool, StoreError> {
        let mut s = self.state()?;
        if s.events_fail {
            return Err(down("keep-awake events"));
        }
        let key = key_of(&row.vm_id, &row.agent_id, &row.name);
        let Some(stored) = s.rows.get_mut(&key) else {
            return Ok(false);
        };
        if stored.user_id != row.user_id
            || stored.notified_at != 0
            || stored.check_at != row.check_at
        {
            return Ok(false);
        }
        stored.notified_at = now;
        let asked = stored.clone();
        s.events.push(asked);
        Ok(true)
    }
}
