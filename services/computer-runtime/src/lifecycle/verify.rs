use std::sync::Arc;

use sha2::{Digest, Sha256};
use tonic::{Code, Status};

use crate::desktop::{RepoFacts, RepoFactsRequest, VerifySpec, VerifyState, VerifyStatus};
use crate::driver::DriverError;
use crate::machine::VmState;
use crate::store::{StoreError, VmKey, VmRow};

use super::super::{driver_status, Lifecycle};
use super::workspace::{refusal_of, VM_IMAGE_OUTDATED};

const CACHE_KEY_CHARS: usize = 32;
const VERIFY_TIMED_OUT: &str = "verify_timed_out";
const VERIFY_INVALID: &str = "verify_invalid_argument";
const VERIFY_QUEUE_FULL: &str = "verify_queue_full";
const REPO_FACTS_BUSY: &str = "repo_facts_busy";
const DAEMON_EXHAUSTED: [&str; 2] = [VERIFY_QUEUE_FULL, REPO_FACTS_BUSY];
const DRIVER_DEADLINES: [&str; 2] = [
    "vm-daemon: verify deadline exceeded",
    "vm-daemon: repo facts deadline exceeded",
];
const DAEMON_REFUSALS: [&str; 7] = [
    "repo_refused",
    "repo_no_git",
    "repo_git_failed",
    "repo_grafts",
    "repo_too_large",
    "verify_setup_needs_vsock",
    "verify_refused",
];

fn cache_key(seed: &str, image_version: &str) -> String {
    let digest = Sha256::digest(format!("{seed}\n{image_version}"));
    hex::encode(digest)[..CACHE_KEY_CHARS].to_string()
}

fn verify_status(e: &DriverError) -> Status {
    let text = e.message();
    if DRIVER_DEADLINES.contains(&text) || refusal_of(text, Code::DeadlineExceeded).is_some() {
        return Status::deadline_exceeded(VERIFY_TIMED_OUT);
    }
    if refusal_of(text, Code::Unimplemented).is_some() {
        return Status::failed_precondition(VM_IMAGE_OUTDATED);
    }
    if refusal_of(text, Code::InvalidArgument).is_some() {
        return Status::invalid_argument(VERIFY_INVALID);
    }
    let exhausted = refusal_of(text, Code::ResourceExhausted);
    if let Some(known) = exhausted.and_then(|m| DAEMON_EXHAUSTED.iter().find(|k| **k == m)) {
        return Status::resource_exhausted(*known);
    }
    let refused = refusal_of(text, Code::FailedPrecondition);
    match refused.and_then(|m| DAEMON_REFUSALS.iter().find(|known| **known == m)) {
        Some(known) => Status::failed_precondition(*known),
        None => driver_status(e),
    }
}

fn lost() -> VerifyStatus {
    VerifyStatus {
        state: VerifyState::Lost,
        setup: None,
        results: Vec::new(),
        stopped: false,
        error: String::new(),
    }
}

impl Lifecycle {
    pub async fn start_verify_run(
        self: &Arc<Self>,
        user_id: &str,
        mut spec: VerifySpec,
        seed: &str,
    ) -> Result<VerifyState, Status> {
        let key = self.verify_key(user_id, &spec.agent_id).await?;
        self.wake_for_workspace(&key).await?;
        let vm = self.workspace_vm(&key, &spec.agent_id).await?;
        spec.cache_key = cache_key(seed, &self.image_version);
        let started = self.desktops.start_checked_verify(&vm.spec(), &spec).await;
        started.map_err(|e| verify_status(&e))
    }

    pub async fn get_verify_run(
        &self,
        user_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Result<VerifyStatus, Status> {
        let Some(vm) = self.awake_vm(user_id, agent_id).await? else {
            return Ok(lost());
        };
        let status = self.desktops.get_verify(&vm.spec(), run_id).await;
        status.map_err(|e| verify_status(&e))
    }

    pub async fn stop_verify_run(
        &self,
        user_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Result<(), Status> {
        let Some(vm) = self.awake_vm(user_id, agent_id).await? else {
            return Ok(());
        };
        let stopped = self.desktops.stop_verify(&vm.spec(), run_id).await;
        stopped.map_err(|e| verify_status(&e))
    }

    pub async fn repo_facts(
        self: &Arc<Self>,
        user_id: &str,
        req: &RepoFactsRequest,
    ) -> Result<RepoFacts, Status> {
        let key = self.verify_key(user_id, &req.agent_id).await?;
        self.wake_for_workspace(&key).await?;
        let vm = self.workspace_vm(&key, &req.agent_id).await?;
        let facts = self.desktops.repo_facts(&vm.spec(), req).await;
        facts.map_err(|e| verify_status(&e))
    }

    async fn verify_key(&self, user_id: &str, agent_id: &str) -> Result<VmKey, Status> {
        if !self.store.agent_exists(user_id, agent_id).await? {
            return Err(Status::from(StoreError::AgentNotOwned));
        }
        Ok(self.place(user_id, agent_id).await?.key)
    }

    async fn awake_vm(&self, user_id: &str, agent_id: &str) -> Result<Option<VmRow>, Status> {
        let key = self.verify_key(user_id, agent_id).await?;
        let running = self.store.get(&key).await?;
        if !running.is_some_and(|vm| vm.state == VmState::Running) {
            return Ok(None);
        }
        match self.active_vm(&key, agent_id).await {
            Ok(vm) => Ok(Some(vm)),
            Err(e) if e.code() == Code::FailedPrecondition && e.message() == "vm_not_running" => {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::clock::FakeClock;
    use crate::desktop::FakeDesktopDriver;
    use crate::driver::FakeDriver;
    use crate::machine::VmKind;
    use crate::memory::MemStore;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    #[test]
    fn a_driver_error_maps_to_the_contracts_refusals_without_the_daemons_text() {
        let daemon = |code: Code, m: &str| format!("vm-daemon: {code}: {m}");
        let failed = (Code::Unavailable, "driver_failed");
        let timed_out = (Code::DeadlineExceeded, VERIFY_TIMED_OUT);
        let mut cases = vec![
            (
                daemon(Code::ResourceExhausted, VERIFY_QUEUE_FULL),
                (Code::ResourceExhausted, VERIFY_QUEUE_FULL),
            ),
            (
                daemon(Code::ResourceExhausted, REPO_FACTS_BUSY),
                (Code::ResourceExhausted, REPO_FACTS_BUSY),
            ),
            (daemon(Code::ResourceExhausted, "other"), failed),
            (daemon(Code::FailedPrecondition, REPO_FACTS_BUSY), failed),
            (
                daemon(Code::InvalidArgument, "bad ~/secret"),
                (Code::InvalidArgument, VERIFY_INVALID),
            ),
            (
                daemon(Code::Unimplemented, ""),
                (Code::FailedPrecondition, VM_IMAGE_OUTDATED),
            ),
            (daemon(Code::DeadlineExceeded, "late"), timed_out),
            (DRIVER_DEADLINES[0].to_string(), timed_out),
            (DRIVER_DEADLINES[1].to_string(), timed_out),
            (daemon(Code::FailedPrecondition, "something_else"), failed),
            (daemon(Code::Internal, "repo_no_git"), failed),
            ("connect refused".to_string(), failed),
        ];
        for known in DAEMON_REFUSALS {
            let text = daemon(Code::FailedPrecondition, known);
            cases.push((text, (Code::FailedPrecondition, known)));
        }
        for (text, expected) in cases {
            let status = verify_status(&DriverError::new(text.clone()));
            assert_eq!((status.code(), status.message()), expected, "{text}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_wake_over_the_budget_calls_no_driver_and_the_next_try_does() {
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let (driver, desktops) = (
            Arc::new(FakeDriver::new()),
            Arc::new(FakeDesktopDriver::new()),
        );
        let clock = Arc::new(FakeClock::new(1_000_000));
        let lc = Lifecycle::new(store, driver.clone(), clock, "img-1".into());
        let lc = Arc::new(lc.with_desktops(desktops.clone()));
        let key = VmKey {
            user_id: USER.into(),
            kind: VmKind::Shared,
            agent_id: None,
        };
        lc.ensure_running(&key).await.unwrap();
        lc.sleep(&key).await.unwrap();
        driver.set_delay(Duration::from_secs(10));
        let spec = VerifySpec {
            agent_id: AGENT.into(),
            ..VerifySpec::default()
        };
        let req = RepoFactsRequest {
            agent_id: AGENT.into(),
            ..RepoFactsRequest::default()
        };

        let late = lc
            .start_verify_run(USER, spec.clone(), "seed")
            .await
            .unwrap_err();
        assert_eq!(
            (late.code(), late.message()),
            (Code::Unavailable, "vm_not_ready")
        );
        lc.sleep(&key).await.unwrap();
        let late = lc.repo_facts(USER, &req).await.unwrap_err();
        assert_eq!(
            (late.code(), late.message()),
            (Code::Unavailable, "vm_not_ready")
        );
        assert_eq!(
            (desktops.verify_calls(), desktops.repo_facts_calls()),
            (vec![], vec![])
        );

        lc.repo_facts(USER, &req).await.unwrap();
        lc.start_verify_run(USER, spec, "seed").await.unwrap();
        assert_eq!(desktops.verify_calls().len(), 1);
    }
}
