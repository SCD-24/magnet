use std::collections::BTreeMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use crate::store::{StoreError, VmRow};

pub const PROGRAMS_RESTORED_EVENT: &str = "computer.programs_restored";

pub const RESTORE_FELL_BACK_EVENT: &str = "computer.restore_fell_back";

pub const RESTART_CAP: i32 = 3;
pub const RESTART_WINDOW_S: i64 = 24 * 60 * 60;

#[derive(Debug, Clone, PartialEq)]
pub struct VmProgram {
    pub vm_id: String,
    pub agent_id: String,
    pub user_id: String,
    pub name: String,
    pub command: String,
    pub desktop: bool,
    pub keep_awake_minutes: Option<i32>,
    pub args: serde_json::Value,
    pub started_by_task_id: String,
    pub decision_id: Option<String>,
    pub restart_count: i32,
    pub restarts_window_start: Option<i64>,
}

impl VmProgram {
    pub fn bump(&mut self, now: i64) -> bool {
        let expired = self
            .restarts_window_start
            .is_none_or(|start| now - start >= RESTART_WINDOW_S);
        if expired {
            self.restarts_window_start = Some(now);
            self.restart_count = 1;
            return true;
        }
        if self.restart_count < RESTART_CAP {
            self.restart_count += 1;
            return true;
        }
        false
    }
}

#[async_trait]
pub trait VmProgramStore: Send + Sync {
    async fn record_program(&self, row: &VmProgram) -> Result<(), StoreError>;
    async fn forget_program(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError>;
    async fn list_programs(&self, vm: &VmRow) -> Result<Vec<VmProgram>, StoreError>;
    async fn bump_restart(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
        now: i64,
    ) -> Result<bool, StoreError>;
    async fn append_programs_restored(&self, vm: &VmRow, payload: &Value)
        -> Result<(), StoreError>;
    async fn append_restore_fell_back(&self, vm: &VmRow, payload: &Value)
        -> Result<(), StoreError>;
}

type Key = (String, String, String);

fn key_of(vm_id: &str, agent_id: &str, name: &str) -> Key {
    (vm_id.to_owned(), agent_id.to_owned(), name.to_owned())
}

#[derive(Debug, Default)]
pub struct MemVmPrograms {
    rows: Mutex<BTreeMap<Key, VmProgram>>,
    events: Mutex<Vec<(String, Value)>>,
}

impl MemVmPrograms {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    fn rows(&self) -> Result<std::sync::MutexGuard<'_, BTreeMap<Key, VmProgram>>, StoreError> {
        self.rows
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))
    }
}

#[async_trait]
impl VmProgramStore for MemVmPrograms {
    async fn record_program(&self, row: &VmProgram) -> Result<(), StoreError> {
        let mut rows = self.rows()?;
        let key = key_of(&row.vm_id, &row.agent_id, &row.name);
        let (count, start) = rows
            .get(&key)
            .filter(|old| old.user_id == row.user_id)
            .map_or((0, None), |old| {
                (old.restart_count, old.restarts_window_start)
            });
        let stored = VmProgram {
            restart_count: count,
            restarts_window_start: start,
            ..row.clone()
        };
        rows.insert(key, stored);
        Ok(())
    }

    async fn forget_program(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError> {
        let mut rows = self.rows()?;
        let key = key_of(&vm.id, agent_id, name);
        if rows.get(&key).is_some_and(|r| r.user_id == vm.user_id) {
            rows.remove(&key);
        }
        Ok(())
    }

    async fn list_programs(&self, vm: &VmRow) -> Result<Vec<VmProgram>, StoreError> {
        let rows = self.rows()?;
        let mine = rows.values();
        let mine = mine.filter(|r| r.vm_id == vm.id && r.user_id == vm.user_id);
        Ok(mine.cloned().collect())
    }

    async fn bump_restart(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut rows = self.rows()?;
        let found = rows.get_mut(&key_of(&vm.id, agent_id, name));
        let found = found.filter(|r| r.user_id == vm.user_id);
        Ok(found.is_some_and(|r| r.bump(now)))
    }

    async fn append_programs_restored(
        &self,
        _vm: &VmRow,
        payload: &Value,
    ) -> Result<(), StoreError> {
        let mut events = self
            .events
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))?;
        events.push((PROGRAMS_RESTORED_EVENT.to_owned(), payload.clone()));
        Ok(())
    }

    async fn append_restore_fell_back(
        &self,
        _vm: &VmRow,
        payload: &Value,
    ) -> Result<(), StoreError> {
        let mut events = self
            .events
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))?;
        events.push((RESTORE_FELL_BACK_EVENT.to_owned(), payload.clone()));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine::{VmKind, VmState};
    use serde_json::json;

    const T0: i64 = 1_700_000_000;

    fn vm(user: &str) -> VmRow {
        VmRow {
            id: "vm1".into(),
            user_id: user.into(),
            kind: VmKind::Shared,
            agent_id: None,
            state: VmState::Running,
            shared_enabled: true,
            image_version: String::new(),
            image_digest: None,
            booted: None,
            fresh_root_next: false,
            root_tainted: false,
            last_active_at: T0,
            state_changed_at: T0,
            version: 1,
            pending: None,
        }
    }

    fn program(name: &str, command: &str, task: &str) -> VmProgram {
        VmProgram {
            vm_id: "vm1".into(),
            agent_id: "a1".into(),
            user_id: "u1".into(),
            name: name.into(),
            command: command.into(),
            desktop: false,
            keep_awake_minutes: None,
            args: json!([name, command]),
            started_by_task_id: task.into(),
            decision_id: None,
            restart_count: 0,
            restarts_window_start: None,
        }
    }

    #[tokio::test]
    async fn rerecording_replaces_the_spec_and_keeps_the_restart_counters() {
        let store = MemVmPrograms::new();
        store
            .record_program(&program("web", "a", "t1"))
            .await
            .unwrap();
        assert!(store
            .bump_restart(&vm("u1"), "a1", "web", T0)
            .await
            .unwrap());
        let mut again = program("web", "b", "t2");
        again.decision_id = Some("d2".into());
        again.restart_count = 9;
        store.record_program(&again).await.unwrap();

        let rows = store.list_programs(&vm("u1")).await.unwrap();
        let expected = VmProgram {
            restart_count: 1,
            restarts_window_start: Some(T0),
            ..again
        };
        assert_eq!(rows, [expected]);
    }

    #[tokio::test]
    async fn restarts_are_capped_per_rolling_window() {
        let store = MemVmPrograms::new();
        store
            .record_program(&program("web", "a", "t1"))
            .await
            .unwrap();
        let mine = vm("u1");
        let bump = |now| store.bump_restart(&mine, "a1", "web", now);
        for i in 0..RESTART_CAP {
            assert!(bump(T0 + i64::from(i)).await.unwrap(), "restart {i}");
        }
        assert!(!bump(T0 + RESTART_WINDOW_S - 1).await.unwrap());
        let row = &store.list_programs(&vm("u1")).await.unwrap()[0];
        assert_eq!(
            (row.restart_count, row.restarts_window_start),
            (RESTART_CAP, Some(T0))
        );

        assert!(bump(T0 + RESTART_WINDOW_S).await.unwrap());
        let row = &store.list_programs(&vm("u1")).await.unwrap()[0];
        let next_window = Some(T0 + RESTART_WINDOW_S);
        assert_eq!(
            (row.restart_count, row.restarts_window_start),
            (1, next_window)
        );
    }

    #[tokio::test]
    async fn a_missing_program_is_never_restarted() {
        let store = MemVmPrograms::new();
        assert!(!store
            .bump_restart(&vm("u1"), "a1", "web", T0)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn forgetting_and_listing_stay_within_the_vm_and_its_user() {
        let store = MemVmPrograms::new();
        store
            .record_program(&program("web", "a", "t1"))
            .await
            .unwrap();
        store
            .record_program(&program("api", "b", "t1"))
            .await
            .unwrap();
        assert_eq!(store.list_programs(&vm("u2")).await.unwrap(), []);
        store.forget_program(&vm("u2"), "a1", "web").await.unwrap();
        assert!(!store
            .bump_restart(&vm("u2"), "a1", "web", T0)
            .await
            .unwrap());

        store.forget_program(&vm("u1"), "a1", "web").await.unwrap();
        let names: Vec<String> = store
            .list_programs(&vm("u1"))
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(names, ["api"]);
    }
}
