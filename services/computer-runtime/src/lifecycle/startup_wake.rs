use std::sync::atomic::{AtomicUsize, Ordering};

use futures_util::stream::{self, StreamExt};

use crate::machine::VmState;
use crate::store::{IdleVm, VmKey, VmRow};

use super::{Lifecycle, SHUTDOWN_HIBERNATE_CONCURRENCY};

pub const STARTUP_WAKE_CONCURRENCY: usize = SHUTDOWN_HIBERNATE_CONCURRENCY;
pub const REASON_STARTUP_RECORDED_PROGRAMS: &str = "startup_recorded_programs";
const STARTUP_WAKE_LIMIT: i64 = i32::MAX as i64;
const WAKEABLE_STATES: [VmState; 2] = [VmState::Hibernated, VmState::Paused];

impl Lifecycle {
    pub async fn wake_recorded_program_vms(&self) -> usize {
        let vms = match self.list_wakeable().await {
            Ok(vms) => vms,
            Err(e) => {
                tracing::error!(error = %e, "startup wake scan failed; vms wake on use");
                return 0;
            }
        };
        let woken = AtomicUsize::new(0);
        stream::iter(&vms)
            .for_each_concurrent(STARTUP_WAKE_CONCURRENCY, |vm| async {
                if self.wake_if_recorded(vm).await {
                    woken.fetch_add(1, Ordering::Relaxed);
                }
            })
            .await;
        woken.into_inner()
    }

    async fn list_wakeable(&self) -> Result<Vec<IdleVm>, crate::store::StoreError> {
        let now = self.clock.now_secs();
        let mut vms: Vec<IdleVm> = Vec::new();
        for state in WAKEABLE_STATES {
            for vm in self.store.list_idle(state, now, STARTUP_WAKE_LIMIT).await? {
                if !vms.iter().any(|seen| seen.id == vm.id) {
                    vms.push(vm);
                }
            }
        }
        Ok(vms)
    }

    async fn wake_if_recorded(&self, idle: &IdleVm) -> bool {
        let Some(vm) = self.wakeable_with_programs(idle).await else {
            return false;
        };
        let key = VmKey {
            user_id: vm.user_id.clone(),
            kind: vm.kind,
            agent_id: vm.agent_id.clone(),
        };
        match self.ensure_running(&key).await {
            Ok(row) => {
                tracing::info!(vm_id = %vm.id, state = %row.state,
                    reason = REASON_STARTUP_RECORDED_PROGRAMS, "vm woken for its programs");
                true
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, reason = REASON_STARTUP_RECORDED_PROGRAMS,
                    "vm not woken at startup; its next use wakes it");
                false
            }
        }
    }

    async fn wakeable_with_programs(&self, idle: &IdleVm) -> Option<VmRow> {
        let vm = match self.store.get_by_id(&idle.user_id, &idle.id).await {
            Ok(Some(vm)) if WAKEABLE_STATES.contains(&vm.state) && vm.pending.is_none() => vm,
            Ok(_) => return None,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %idle.id, "startup wake re-read failed");
                return None;
            }
        };
        match self.vm_programs.list_programs(&vm).await {
            Ok(rows) if rows.is_empty() => None,
            Ok(_) => Some(vm),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "startup wake: programs unreadable");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use crate::clock::FakeClock;
    use crate::driver::FakeDriver;
    use crate::machine::{VmKind, VmState};
    use crate::memory::MemStore;
    use crate::store::{VmKey, VmStore};
    use crate::vm_programs::{MemVmPrograms, VmProgram, VmProgramStore};

    use super::Lifecycle;

    const WITH_PROGRAMS: &str = "user-1";
    const WITHOUT_PROGRAMS: &str = "user-2";

    fn key(user: &str) -> VmKey {
        VmKey {
            user_id: user.into(),
            kind: VmKind::Shared,
            agent_id: None,
        }
    }

    struct Fixture {
        lifecycle: Lifecycle,
        driver: Arc<FakeDriver>,
        store: Arc<MemStore>,
    }

    async fn hibernated_pair() -> Fixture {
        let store = Arc::new(MemStore::new());
        let driver = Arc::new(FakeDriver::strict());
        let programs = Arc::new(MemVmPrograms::new());
        let lifecycle = Lifecycle::new(
            store.clone(),
            driver.clone(),
            Arc::new(FakeClock::new(0)),
            "img".into(),
        )
        .with_settings(store.clone())
        .with_vm_programs(programs.clone());
        for user in [WITH_PROGRAMS, WITHOUT_PROGRAMS] {
            lifecycle.ensure_running(&key(user)).await.unwrap();
            lifecycle.sleep(&key(user)).await.unwrap();
            lifecycle.sleep(&key(user)).await.unwrap();
        }
        let vm = store.get(&key(WITH_PROGRAMS)).await.unwrap().unwrap();
        programs.record_program(&program(&vm.id)).await.unwrap();
        Fixture {
            lifecycle,
            driver,
            store,
        }
    }

    fn program(vm_id: &str) -> VmProgram {
        VmProgram {
            vm_id: vm_id.into(),
            agent_id: "agent-1".into(),
            user_id: WITH_PROGRAMS.into(),
            name: "web".into(),
            command: "python3 -m http.server".into(),
            desktop: false,
            keep_awake_minutes: None,
            args: json!({ "name": "web" }),
            started_by_task_id: "task-1".into(),
            decision_id: None,
            restart_count: 0,
            restarts_window_start: None,
        }
    }

    async fn state(f: &Fixture, user: &str) -> VmState {
        f.store.get(&key(user)).await.unwrap().unwrap().state
    }

    #[tokio::test]
    async fn only_the_vm_with_recorded_programs_is_woken_once() {
        let f = hibernated_pair().await;
        assert_eq!(f.lifecycle.wake_recorded_program_vms().await, 1);
        assert_eq!(state(&f, WITH_PROGRAMS).await, VmState::Running);
        assert_eq!(state(&f, WITHOUT_PROGRAMS).await, VmState::Hibernated);
        assert_eq!(f.driver.count("restore"), 1);
        assert_eq!(f.lifecycle.wake_recorded_program_vms().await, 0);
        assert_eq!(f.driver.count("restore"), 1);
    }

    #[tokio::test]
    async fn a_paused_vm_is_woken_only_with_recorded_programs() {
        let f = hibernated_pair().await;
        for user in [WITH_PROGRAMS, WITHOUT_PROGRAMS] {
            f.lifecycle.ensure_running(&key(user)).await.unwrap();
            f.lifecycle.sleep(&key(user)).await.unwrap();
            assert_eq!(state(&f, user).await, VmState::Paused);
        }
        let restores = f.driver.count("restore");
        assert_eq!(f.lifecycle.wake_recorded_program_vms().await, 1);
        assert_eq!(state(&f, WITH_PROGRAMS).await, VmState::Running);
        assert_eq!(state(&f, WITHOUT_PROGRAMS).await, VmState::Paused);
        assert_eq!(f.lifecycle.wake_recorded_program_vms().await, 0);
        assert_eq!(f.driver.count("restore"), restores);
    }

    #[tokio::test]
    async fn a_failing_wake_is_skipped() {
        let f = hibernated_pair().await;
        f.driver.fail_on("restore");
        assert_eq!(f.lifecycle.wake_recorded_program_vms().await, 0);
        assert_eq!(f.driver.count("restore"), 1);
        assert_eq!(state(&f, WITHOUT_PROGRAMS).await, VmState::Hibernated);
    }
}
