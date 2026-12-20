use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;
use tonic::{Code, Status};

use crate::api::packages::reinstall::activity_interval;
use crate::desktop::{
    FinishedWorkspace, MergeRequest, MergedWorkspaces, PreparedWorkspace, WorkspaceRequest,
};
use crate::driver::DriverError;
use crate::store::{StoreError, VmKey, VmRow};

use super::super::{driver_status, vm_not_ready, Lifecycle};

const WORKSPACE_WAKE_BUDGET: Duration = Duration::from_secs(5);
pub(super) const VM_IMAGE_OUTDATED: &str = "vm_image_outdated";
const WORKSPACE_TIMED_OUT: &str = "workspace_timed_out";
const WORKSPACE_INVALID: &str = "workspace_invalid_argument";
const DAEMON_PREFIX: &str = "vm-daemon: ";
const DRIVER_DEADLINE: &str = "vm-daemon: workspace deadline exceeded";
const DAEMON_REFUSALS: [&str; 4] = [
    "workspace_git_failed",
    "workspace_refused",
    "workspace_no_git",
    "workspace_target_missing",
];

pub(super) fn refusal_of(text: &str, code: Code) -> Option<&str> {
    let answer = text.strip_prefix(DAEMON_PREFIX)?;
    answer.strip_prefix(&format!("{code}: "))
}

fn workspace_status(e: &DriverError) -> Status {
    let text = e.message();
    if text == DRIVER_DEADLINE || refusal_of(text, Code::DeadlineExceeded).is_some() {
        return Status::deadline_exceeded(WORKSPACE_TIMED_OUT);
    }
    if refusal_of(text, Code::Unimplemented).is_some() {
        return Status::failed_precondition(VM_IMAGE_OUTDATED);
    }
    if refusal_of(text, Code::InvalidArgument).is_some() {
        return Status::invalid_argument(WORKSPACE_INVALID);
    }
    let refused = refusal_of(text, Code::FailedPrecondition);
    match refused.and_then(|m| DAEMON_REFUSALS.iter().find(|known| **known == m)) {
        Some(known) => Status::failed_precondition(*known),
        None => driver_status(e),
    }
}

fn within_wake_budget(took: Duration) -> Result<(), Status> {
    if took > WORKSPACE_WAKE_BUDGET {
        return Err(vm_not_ready());
    }
    Ok(())
}

impl Lifecycle {
    pub async fn prepare_sub_agent_workspace(
        self: &Arc<Self>,
        user_id: &str,
        req: &WorkspaceRequest,
    ) -> Result<PreparedWorkspace, Status> {
        let key = self.workspace_key(user_id, &req.agent_id).await?;
        self.wake_for_workspace(&key).await?;
        let vm = self.workspace_vm(&key, &req.agent_id).await?;
        let made = self.desktops.prepare_workspace(&vm.spec(), req).await;
        made.map_err(|e| workspace_status(&e))
    }

    pub async fn finish_sub_agent_workspace(
        self: &Arc<Self>,
        user_id: &str,
        agent_id: &str,
        sub_agent_id: &str,
        repo_path: Option<&str>,
        base_sha: &str,
    ) -> Result<FinishedWorkspace, Status> {
        let key = self.workspace_key(user_id, agent_id).await?;
        let vm = self.workspace_vm(&key, agent_id).await?;
        let spec = vm.spec();
        let finish =
            self.desktops
                .finish_workspace(&spec, agent_id, sub_agent_id, repo_path, base_sha);
        finish.await.map_err(|e| workspace_status(&e))
    }

    pub async fn merge_sub_agent_workspaces(
        self: &Arc<Self>,
        user_id: &str,
        req: &MergeRequest,
    ) -> Result<MergedWorkspaces, Status> {
        let key = self.workspace_key(user_id, &req.agent_id).await?;
        self.wake_for_workspace(&key).await?;
        let vm = self.workspace_vm(&key, &req.agent_id).await?;
        let merged = self.merge_active(&vm, req).await;
        merged.map_err(|e| workspace_status(&e))
    }

    async fn workspace_key(&self, user_id: &str, agent_id: &str) -> Result<VmKey, Status> {
        if !self.store.agent_exists(user_id, agent_id).await? {
            return Err(Status::from(StoreError::AgentNotOwned));
        }
        Ok(self.place(user_id, agent_id).await?.key)
    }

    pub(super) async fn wake_for_workspace(self: &Arc<Self>, key: &VmKey) -> Result<(), Status> {
        let begun = Instant::now();
        self.wait_running(key).await?;
        within_wake_budget(begun.elapsed())
    }

    pub(super) async fn workspace_vm(&self, key: &VmKey, agent_id: &str) -> Result<VmRow, Status> {
        let vm = self.running_vm(key, agent_id).await?;
        if self.off_target(&vm).await {
            return Err(Status::failed_precondition(VM_IMAGE_OUTDATED));
        }
        self.active_vm(key, agent_id).await
    }

    async fn merge_active(
        &self,
        vm: &VmRow,
        req: &MergeRequest,
    ) -> Result<MergedWorkspaces, DriverError> {
        let spec = vm.spec();
        let merge = self.desktops.merge_workspaces(&spec, req);
        tokio::pin!(merge);
        let mut ticker = tokio::time::interval(activity_interval(self.pause_after));
        loop {
            tokio::select! {
                merged = &mut merge => return merged,
                _ = ticker.tick() => {
                    if let Err(e) = self.store.touch(vm, self.clock.now_secs()).await {
                        tracing::warn!(vm_id = %vm.id, error = %e, "merge activity not recorded");
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::{Clock, FakeClock};
    use crate::desktop::{FakeDesktopDriver, MergeBranch};
    use crate::driver::FakeDriver;
    use crate::machine::VmKind;
    use crate::memory::MemStore;
    use crate::store::VmStore;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const SUB: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    const START: i64 = 1_000_000;
    const SHORT_PAUSE: i64 = 30;
    const MERGE_HELD: Duration = Duration::from_secs(300);

    struct Fx {
        lc: Arc<Lifecycle>,
        store: Arc<MemStore>,
        driver: Arc<FakeDriver>,
        desktops: Arc<FakeDesktopDriver>,
        clock: Arc<FakeClock>,
    }

    fn fixture(pause_after: i64) -> Fx {
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let driver = Arc::new(FakeDriver::new());
        let desktops = Arc::new(FakeDesktopDriver::new());
        let clock = Arc::new(FakeClock::new(START));
        let lc = Lifecycle::new(store.clone(), driver.clone(), clock.clone(), "img-1".into())
            .with_desktops(desktops.clone())
            .with_pause_after(pause_after);
        Fx {
            lc: Arc::new(lc),
            store,
            driver,
            desktops,
            clock,
        }
    }

    fn key() -> VmKey {
        VmKey {
            user_id: USER.into(),
            kind: VmKind::Shared,
            agent_id: None,
        }
    }

    fn prepare_request() -> WorkspaceRequest {
        WorkspaceRequest {
            agent_id: AGENT.into(),
            sub_agent_id: SUB.into(),
            repo_path: None,
            base_ref: String::new(),
            request_id: "r1".into(),
        }
    }

    fn merge_request() -> MergeRequest {
        let branch = MergeBranch {
            sub_agent_id: SUB.into(),
            head_sha: String::new(),
        };
        MergeRequest {
            agent_id: AGENT.into(),
            repo_path: "~/repo".into(),
            target_branch: "main".into(),
            branches: vec![branch],
            request_id: "r1".into(),
        }
    }

    async fn a_held_merge_records_activity_each_interval(pause_after: i64) {
        let f = fixture(pause_after);
        f.lc.ensure_running(&key()).await.unwrap();
        f.desktops.set_merge_delay(MERGE_HELD);
        let lc = f.lc.clone();
        let merging =
            tokio::spawn(
                async move { lc.merge_sub_agent_workspaces(USER, &merge_request()).await },
            );
        let every = activity_interval(pause_after);
        tokio::time::sleep(Duration::from_secs(1)).await;
        for _ in 0..3 {
            f.clock.advance(i64::try_from(every.as_secs()).unwrap());
            tokio::time::sleep(every).await;
            let vm = f.store.get(&key()).await.unwrap().unwrap();
            assert_eq!(vm.last_active_at, f.clock.now_secs(), "{pause_after}");
        }
        let merged = merging.await.unwrap().unwrap();
        assert_eq!(merged.results.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_merge_keeps_recording_activity_on_its_vm() {
        a_held_merge_records_activity_each_interval(crate::config::DEFAULT_PAUSE_AFTER_SECS).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_short_pause_timeout_paces_the_merge_activity() {
        a_held_merge_records_activity_each_interval(SHORT_PAUSE).await;
    }

    #[test]
    fn a_wake_within_the_budget_goes_on_and_a_longer_one_is_not_ready() {
        assert!(within_wake_budget(Duration::ZERO).is_ok());
        assert!(within_wake_budget(WORKSPACE_WAKE_BUDGET).is_ok());
        let late = within_wake_budget(WORKSPACE_WAKE_BUDGET + Duration::from_millis(1));
        let late = late.unwrap_err();
        assert_eq!(
            (late.code(), late.message()),
            (Code::Unavailable, "vm_not_ready")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_wake_over_the_budget_calls_no_driver_and_the_next_try_does() {
        let f = fixture(crate::config::DEFAULT_PAUSE_AFTER_SECS);
        f.lc.ensure_running(&key()).await.unwrap();
        f.lc.sleep(&key()).await.unwrap();
        f.driver
            .set_delay(WORKSPACE_WAKE_BUDGET + Duration::from_secs(5));

        let req = prepare_request();
        let late = f.lc.prepare_sub_agent_workspace(USER, &req);
        let late = late.await.unwrap_err();
        assert_eq!(
            (late.code(), late.message()),
            (Code::Unavailable, "vm_not_ready")
        );
        assert_eq!(f.desktops.workspace_calls(), vec![]);

        let made = f.lc.prepare_sub_agent_workspace(USER, &req);
        assert_eq!(made.await.unwrap().kind, "folder");
        assert_eq!(f.desktops.workspace_calls().len(), 1);
    }

    #[test]
    fn a_driver_error_maps_to_the_contracts_refusals_without_the_daemons_text() {
        let daemon = |code: Code, m: &str| format!("vm-daemon: {code}: {m}");
        let outdated = (Code::FailedPrecondition, VM_IMAGE_OUTDATED);
        let timed_out = (Code::DeadlineExceeded, WORKSPACE_TIMED_OUT);
        let invalid = (Code::InvalidArgument, WORKSPACE_INVALID);
        let failed = (Code::Unavailable, "driver_failed");
        for message in [
            "workspace_git_failed",
            "workspace_refused",
            "workspace_no_git",
            "workspace_target_missing",
        ] {
            let text = daemon(Code::FailedPrecondition, message);
            let status = workspace_status(&DriverError::new(text));
            assert_eq!(
                (status.code(), status.message()),
                (Code::FailedPrecondition, message)
            );
        }
        for (text, expected) in [
            (daemon(Code::Unimplemented, ""), outdated),
            (daemon(Code::DeadlineExceeded, "late"), timed_out),
            (DRIVER_DEADLINE.to_string(), timed_out),
            (daemon(Code::InvalidArgument, "bad ref ~/secret"), invalid),
            (daemon(Code::FailedPrecondition, "something_else"), failed),
            (daemon(Code::Internal, "workspace_no_git"), failed),
            ("workspace_no_git".to_string(), failed),
            ("connect refused".to_string(), failed),
        ] {
            let status = workspace_status(&DriverError::new(text.clone()));
            assert_eq!((status.code(), status.message()), expected, "{text}");
        }
    }
}
