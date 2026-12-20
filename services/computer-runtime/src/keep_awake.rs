use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use crate::desktop::ProgramLogMark;
use crate::store::{StoreError, VmRow, VmStore};

pub const CHECK_DUE_EVENT: &str = "computer.keep_awake_check_due";

pub const AUTO_RENEWED_EVENT: &str = "computer.keep_awake_auto_renewed";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepAwakeRow {
    pub vm_id: String,
    pub agent_id: String,
    pub user_id: String,
    pub name: String,
    pub task_id: String,
    pub check_at: i64,
    pub notified_at: i64,
    pub minutes: Option<i64>,
    pub log_mark: Option<ProgramLogMark>,
    pub auto_renewals: i64,
}

#[async_trait]
pub trait KeepAwakeStore: Send + Sync {
    async fn put_keep_awake(&self, row: &KeepAwakeRow) -> Result<(), StoreError>;
    async fn drop_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError>;
    async fn drop_agent_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
    ) -> Result<(), StoreError>;
    async fn clear_vm_keep_awake(&self, vm: &VmRow) -> Result<(), StoreError>;
    async fn keep_awake_rows(&self, vm: &VmRow) -> Result<Vec<KeepAwakeRow>, StoreError>;
    async fn mark_check_due(&self, row: &KeepAwakeRow, now: i64) -> Result<bool, StoreError>;
    async fn record_log_mark(
        &self,
        row: &KeepAwakeRow,
        mark: ProgramLogMark,
    ) -> Result<bool, StoreError>;
    async fn auto_renew(
        &self,
        row: &KeepAwakeRow,
        check_at: i64,
        mark: ProgramLogMark,
    ) -> Result<bool, StoreError>;
}

type Key = (String, String, String);

#[derive(Debug, Default)]
struct MemState {
    rows: BTreeMap<Key, KeepAwakeRow>,
    events: Vec<KeepAwakeRow>,
    renewed: Vec<(KeepAwakeRow, i64)>,
    writes_fail: bool,
    rows_fail: bool,
    events_fail: bool,
}

pub struct MemKeepAwake {
    state: Mutex<MemState>,
    vms: Arc<dyn VmStore>,
}

fn key_of(vm_id: &str, agent_id: &str, name: &str) -> Key {
    (vm_id.to_owned(), agent_id.to_owned(), name.to_owned())
}

fn down(what: &str) -> StoreError {
    StoreError::Backend(format!("{what} unavailable"))
}

impl MemKeepAwake {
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

    pub fn fail_writes(&self, fail: bool) {
        self.set(|s| s.writes_fail = fail);
    }

    pub fn fail_rows(&self, fail: bool) {
        self.set(|s| s.rows_fail = fail);
    }

    pub fn fail_events(&self, fail: bool) {
        self.set(|s| s.events_fail = fail);
    }

    #[must_use]
    pub fn rows(&self) -> Vec<KeepAwakeRow> {
        self.state
            .lock()
            .map_or_default(|s| s.rows.values().cloned().collect())
    }

    #[must_use]
    pub fn events(&self) -> Vec<KeepAwakeRow> {
        self.state.lock().map_or_default(|s| s.events.clone())
    }

    #[must_use]
    pub fn renewals(&self) -> Vec<(KeepAwakeRow, i64)> {
        self.state.lock().map_or_default(|s| s.renewed.clone())
    }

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

    async fn record_log_mark(
        &self,
        row: &KeepAwakeRow,
        mark: ProgramLogMark,
    ) -> Result<bool, StoreError> {
        let mut s = self.state()?;
        if s.writes_fail {
            return Err(down("keep-awake writes"));
        }
        let Some(stored) = s
            .rows
            .get_mut(&key_of(&row.vm_id, &row.agent_id, &row.name))
        else {
            return Ok(false);
        };
        if stored.user_id != row.user_id
            || stored.notified_at != 0
            || stored.check_at != row.check_at
        {
            return Ok(false);
        }
        stored.log_mark = Some(mark);
        Ok(true)
    }

    async fn auto_renew(
        &self,
        row: &KeepAwakeRow,
        check_at: i64,
        mark: ProgramLogMark,
    ) -> Result<bool, StoreError> {
        let mut s = self.state()?;
        if s.writes_fail {
            return Err(down("keep-awake writes"));
        }
        let Some(stored) = s
            .rows
            .get_mut(&key_of(&row.vm_id, &row.agent_id, &row.name))
        else {
            return Ok(false);
        };
        if stored.user_id != row.user_id
            || stored.notified_at != 0
            || stored.check_at != row.check_at
            || stored.auto_renewals != row.auto_renewals
        {
            return Ok(false);
        }
        let before = stored.clone();
        stored.check_at = check_at;
        stored.auto_renewals += 1;
        stored.log_mark = Some(mark);
        s.renewed.push((before, check_at));
        Ok(true)
    }
}
