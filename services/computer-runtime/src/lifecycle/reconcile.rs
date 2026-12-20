use tonic::Status;

use crate::machine::{next, Transition, VmState};
use crate::store::VmRow;

use super::{driver_status, Lifecycle, REASON_VMM_LOST};

const RECONCILE_LIMIT: i64 = i32::MAX as i64;

impl Lifecycle {
    pub async fn reconcile_vmms(&self) -> usize {
        self.reconcile_lost_vmms().await.len()
    }

    pub async fn reconcile_lost_vmms(&self) -> Vec<VmRow> {
        let now = self.clock.now_secs();
        let rows = match self
            .store
            .list_idle(VmState::Running, now, RECONCILE_LIMIT)
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                tracing::error!(error = %e, "vmm reconcile scan failed");
                return Vec::new();
            }
        };
        let mut failed = Vec::new();
        for vm in rows {
            failed.extend(self.fail_if_vmm_lost(&vm.user_id, &vm.id).await);
        }
        failed
    }

    async fn fail_if_vmm_lost(&self, user_id: &str, id: &str) -> Option<VmRow> {
        let row = match self.store.get_by_id(user_id, id).await {
            Ok(Some(row)) if row.state == VmState::Running && row.pending.is_none() => row,
            Ok(_) => return None,
            Err(e) => {
                tracing::error!(error = %e, vm_id = %id, "vmm reconcile re-read failed");
                return None;
            }
        };
        match self.fail_vmm_lost(&row, self.clock.now_secs()).await {
            Ok(moved) => moved,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %id, "vmm reconcile fail skipped");
                None
            }
        }
    }

    pub(crate) async fn fail_vmm_lost(
        &self,
        row: &VmRow,
        now: i64,
    ) -> Result<Option<VmRow>, Status> {
        let spec = row.spec();
        if self
            .driver
            .has_vmm(&spec)
            .await
            .map_err(|e| driver_status(&e))?
        {
            return Ok(None);
        }
        if self
            .driver
            .has_snapshot(&spec)
            .await
            .map_err(|e| driver_status(&e))?
        {
            return Ok(None);
        }
        let to = next(Some(row.state), Transition::Fail)?;
        Ok(self
            .store
            .transition(row, to, REASON_VMM_LOST, now, false, None)
            .await?)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use crate::clock::FakeClock;
    use crate::driver::{FakeDriver, VmDriver};
    use crate::machine::{VmKind, VmState};
    use crate::memory::MemStore;
    use crate::store::VmKey;

    use super::{Lifecycle, REASON_VMM_LOST};

    const USER: &str = "user-1";
    const DELAY: Duration = Duration::from_secs(5);
    const CALLERS: usize = 6;

    struct Fixture {
        lifecycle: Arc<Lifecycle>,
        driver: Arc<FakeDriver>,
        store: Arc<MemStore>,
    }

    fn key() -> VmKey {
        VmKey {
            user_id: USER.into(),
            kind: VmKind::Shared,
            agent_id: None,
        }
    }

    async fn slept(sleeps: usize) -> Fixture {
        let store = Arc::new(MemStore::new());
        let driver = Arc::new(FakeDriver::strict());
        let clock = Arc::new(FakeClock::new(0));
        let lc = Lifecycle::new(store.clone(), driver.clone(), clock, "img".into());
        let lifecycle = Arc::new(lc.with_settings(store.clone()));
        lifecycle.ensure_running(&key()).await.unwrap();
        for _ in 0..sleeps {
            lifecycle.sleep(&key()).await.unwrap();
        }
        Fixture {
            lifecycle,
            driver,
            store,
        }
    }

    async fn paused_without_vmm() -> Fixture {
        let f = slept(1).await;
        let spec = f.store.rows()[0].spec();
        f.driver.stop(&spec).await.unwrap();
        assert!(!f.driver.has_vmm(&spec).await.unwrap());
        assert!(!f.driver.has_snapshot(&spec).await.unwrap());
        assert_eq!(f.store.rows()[0].state, VmState::Paused);
        f
    }

    fn reasons(store: &MemStore) -> Vec<String> {
        store.events().into_iter().map(|e| e.reason).collect()
    }

    #[tokio::test]
    async fn a_paused_vm_without_a_vmm_cold_boots_on_its_next_use() {
        let f = paused_without_vmm().await;
        let row = f.lifecycle.ensure_running(&key()).await.unwrap();
        assert_eq!((row.state, row.pending), (VmState::Running, None));
        assert_eq!(f.driver.count("resume"), 0);
        assert_eq!(f.driver.count("reset"), 1);
        assert!(f.driver.has_vmm(&row.spec()).await.unwrap());
        assert!(reasons(&f.store).contains(&REASON_VMM_LOST.to_string()));
    }

    #[tokio::test]
    async fn a_hibernated_vm_still_restores_from_its_snapshot() {
        let f = slept(2).await;
        assert_eq!(f.store.rows()[0].state, VmState::Hibernated);
        let row = f.lifecycle.ensure_running(&key()).await.unwrap();
        assert_eq!(row.state, VmState::Running);
        assert_eq!(f.driver.count("restore"), 1);
        assert_eq!(f.driver.count("reset"), 0);
        assert!(!reasons(&f.store).contains(&REASON_VMM_LOST.to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_uses_of_a_paused_vm_without_a_vmm_boot_it_once() {
        let f = paused_without_vmm().await;
        f.driver.set_delay(DELAY);
        let calls: Vec<_> = (0..CALLERS)
            .map(|_| {
                let lc = f.lifecycle.clone();
                tokio::spawn(async move { lc.ensure_running(&key()).await })
            })
            .collect();
        for c in calls {
            c.await.unwrap().unwrap();
        }
        assert_eq!(f.driver.count("reset"), 1);
        assert_eq!(f.driver.count("resume"), 0);
        assert_eq!(f.store.rows()[0].state, VmState::Running);
    }

    #[tokio::test]
    async fn a_failing_cold_boot_surfaces_its_error_once() {
        let f = paused_without_vmm().await;
        f.driver.fail_on("reset");
        let err = f.lifecycle.ensure_running(&key()).await.unwrap_err();
        assert_eq!(err.message(), "driver_failed");
        assert_eq!(f.driver.count("reset"), 1);
        assert_eq!(f.store.rows()[0].state, VmState::Failed);
    }
}
