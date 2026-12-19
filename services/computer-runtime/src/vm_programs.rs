//! Background programs started on a VM, kept so they can be started again after the VM cold
//! boots (migration 0158). One row per VM, agent and program name holds the exact `start_program`
//! arguments, ready to replay, and the restarts in the current window: a program is restarted at
//! most [`RESTART_CAP`] times per [`RESTART_WINDOW_S`]. Policy Guard reads the rows, under the
//! user's `app.user_id`, to let a restart continuation start the same program again. Once a cold
//! boot started them again, each agent gets one [`PROGRAMS_RESTORED_EVENT`].

use std::collections::BTreeMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use crate::store::{StoreError, VmRow};

/// The event that tells which of an agent's programs a cold boot started again and which not.
pub const PROGRAMS_RESTORED_EVENT: &str = "computer.programs_restored";

/// The audit event of a restore that came up by a cold boot instead of loading the snapshot
/// (migration 0340): payload `{vm_id, reason, kind, agent_id}`, the reason a
/// [`crate::driver::ColdBootReason`] name, `kind` `shared` or `isolated`, `agent_id` null if and
/// only if shared. Also appended for the routine `identity_renewal` (no migration needed: the
/// type is the same). The name is imperfect, as a renewal is not a fallback; it is kept, not
/// renamed, so the stored type and its policies stay as they are.
pub const RESTORE_FELL_BACK_EVENT: &str = "computer.restore_fell_back";

/// Most restarts of one program within one [`RESTART_WINDOW_S`].
pub const RESTART_CAP: i32 = 3;
/// Length of the rolling restart window, in seconds (24 h).
pub const RESTART_WINDOW_S: i64 = 24 * 60 * 60;

/// One program an agent started on a VM.
#[derive(Debug, Clone, PartialEq)]
pub struct VmProgram {
    /// The VM.
    pub vm_id: String,
    /// The agent that started the program.
    pub agent_id: String,
    /// Owning user.
    pub user_id: String,
    /// The program's name, as given to `start_program` (agent-chosen, untrusted text).
    pub name: String,
    /// The command line, as given to `start_program`.
    pub command: String,
    /// Whether the program runs on the desktop session.
    pub desktop: bool,
    /// The `keep_awake_minutes` of the call, if any.
    pub keep_awake_minutes: Option<i32>,
    /// The exact `start_program` input arguments, ready to replay.
    pub args: serde_json::Value,
    /// The task whose call started the program.
    pub started_by_task_id: String,
    /// The policy decision that allowed the start, if known.
    pub decision_id: Option<String>,
    /// Restarts in the current window.
    pub restart_count: i32,
    /// When the current window began, in epoch seconds; `None` before the first restart.
    pub restarts_window_start: Option<i64>,
}

impl VmProgram {
    /// Counts one restart at `now` when the cap allows it, starting a new window once the last
    /// one is [`RESTART_WINDOW_S`] old; answers whether it was allowed, changing nothing if not.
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

/// Persistence of [`VmProgram`] rows. Every call is scoped to the VM's user.
#[async_trait]
pub trait VmProgramStore: Send + Sync {
    /// Inserts `row` with no restarts counted, or replaces the spec, task and decision of the row
    /// of its VM, agent and name, keeping that row's restart counters.
    async fn record_program(&self, row: &VmProgram) -> Result<(), StoreError>;
    /// Removes the row of program `name` of `agent_id` on `vm`, if any.
    async fn forget_program(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError>;
    /// The rows on `vm`, ordered by agent then name.
    async fn list_programs(&self, vm: &VmRow) -> Result<Vec<VmProgram>, StoreError>;
    /// Counts one restart of program `name` of `agent_id` on `vm` at `now` (epoch seconds), as
    /// [`VmProgram::bump`], atomically; answers whether it was allowed. `false` when no row exists.
    async fn bump_restart(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
        now: i64,
    ) -> Result<bool, StoreError>;
    /// Appends one [`PROGRAMS_RESTORED_EVENT`] with `payload` for the user of `vm`.
    async fn append_programs_restored(&self, vm: &VmRow, payload: &Value)
        -> Result<(), StoreError>;
    /// Appends one [`RESTORE_FELL_BACK_EVENT`] with `payload` for the user of `vm`.
    async fn append_restore_fell_back(&self, vm: &VmRow, payload: &Value)
        -> Result<(), StoreError>;
}

type Key = (String, String, String);

fn key_of(vm_id: &str, agent_id: &str, name: &str) -> Key {
    (vm_id.to_owned(), agent_id.to_owned(), name.to_owned())
}

/// The in-memory [`VmProgramStore`]: the lifecycle's default and the tests'.
#[derive(Debug, Default)]
pub struct MemVmPrograms {
    rows: Mutex<BTreeMap<Key, VmProgram>>,
    events: Mutex<Vec<(String, Value)>>,
}

impl MemVmPrograms {
    /// Empty.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Every event appended so far, as (type, payload), in order.
    ///
    /// # Panics
    /// When the lock is poisoned.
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
