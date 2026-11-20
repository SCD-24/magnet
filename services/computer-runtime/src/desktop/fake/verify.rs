//! The fake daemon's verify-run seam.

use std::collections::HashMap;

use async_trait::async_trait;

use super::super::{VerifyDriver, VerifySpec, VerifyState, VerifyStatus};
use super::FakeDesktopDriver;
use crate::driver::{DriverError, VmSpec};

/// One recorded verify call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifyCall {
    /// A `start_verify`.
    Start {
        /// The VM the call was for.
        vm_id: String,
        /// The run it asked for.
        spec: VerifySpec,
    },
    /// A `start_checked_verify`.
    StartChecked {
        /// The VM the call was for.
        vm_id: String,
        /// The run it asked for.
        spec: VerifySpec,
    },
    /// A `get_verify`.
    Get {
        /// The VM the call was for.
        vm_id: String,
        /// The run asked about.
        run_id: String,
    },
    /// A `stop_verify`.
    Stop {
        /// The VM the call was for.
        vm_id: String,
        /// The run to stop.
        run_id: String,
    },
}

/// What the fake verify seam answers and what it saw.
#[derive(Debug, Default)]
pub(super) struct FakeVerify {
    /// What each known run reports, by run id.
    runs: HashMap<String, VerifyStatus>,
    /// The error every later call fails with, while set.
    failure: Option<String>,
    /// Every call, in order.
    calls: Vec<VerifyCall>,
}

/// What a run reports before a test sets anything: `state` and nothing else.
fn bare(state: VerifyState) -> VerifyStatus {
    VerifyStatus {
        state,
        setup: None,
        results: Vec::new(),
        stopped: false,
        error: String::new(),
    }
}

impl FakeVerify {
    /// Records `call`, then the failure set with [`FakeDesktopDriver::fail_verify`], if any.
    fn record(&mut self, call: VerifyCall) -> Result<(), DriverError> {
        self.calls.push(call);
        self.failure
            .clone()
            .map_or(Ok(()), |e| Err(DriverError::new(e)))
    }

    /// Records the start `call`, then makes `run_id` a known run, [`VerifyState::Queued`], or
    /// answers the state of the known one.
    fn start(&mut self, call: VerifyCall, run_id: &str) -> Result<VerifyState, DriverError> {
        self.record(call)?;
        let run = self.runs.entry(run_id.to_string());
        Ok(run.or_insert_with(|| bare(VerifyState::Queued)).state)
    }
}

impl FakeDesktopDriver {
    /// Makes run `run_id` known and report `status` until set again.
    pub fn set_verify_status(&self, run_id: &str, status: VerifyStatus) {
        let mut state = self.verify.lock().unwrap();
        state.runs.insert(run_id.to_string(), status);
    }

    /// Makes every later verify call fail with `error` (after it is recorded), or, with `None`,
    /// answer again.
    pub fn fail_verify(&self, error: Option<&str>) {
        self.verify.lock().unwrap().failure = error.map(str::to_string);
    }

    /// Every verify call so far, in order; these are not in [`FakeDesktopDriver::calls`].
    #[must_use]
    pub fn verify_calls(&self) -> Vec<VerifyCall> {
        self.verify.lock().unwrap().calls.clone()
    }
}

#[async_trait]
impl VerifyDriver for FakeDesktopDriver {
    /// A new run id becomes a known run, [`VerifyState::Queued`]; a known one answers its state.
    async fn start_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError> {
        let call = VerifyCall::Start {
            vm_id: vm.id.clone(),
            spec: spec.clone(),
        };
        self.verify.lock().unwrap().start(call, &spec.run_id)
    }

    /// As [`Self::start_verify`], recorded as [`VerifyCall::StartChecked`]. The spec's new fields
    /// are kept in the record; the fake runs nothing, so it resolves nothing either.
    async fn start_checked_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError> {
        let call = VerifyCall::StartChecked {
            vm_id: vm.id.clone(),
            spec: spec.clone(),
        };
        self.verify.lock().unwrap().start(call, &spec.run_id)
    }

    /// What the run reports; a run the fake does not know is [`VerifyState::Unknown`].
    async fn get_verify(&self, vm: &VmSpec, run_id: &str) -> Result<VerifyStatus, DriverError> {
        let mut state = self.verify.lock().unwrap();
        state.record(VerifyCall::Get {
            vm_id: vm.id.clone(),
            run_id: run_id.to_string(),
        })?;
        let known = state.runs.get(run_id).cloned();
        Ok(known.unwrap_or_else(|| bare(VerifyState::Unknown)))
    }

    /// A queued or running run becomes stopped and [`VerifyState::Done`]; any other is left alone.
    async fn stop_verify(&self, vm: &VmSpec, run_id: &str) -> Result<(), DriverError> {
        let mut state = self.verify.lock().unwrap();
        state.record(VerifyCall::Stop {
            vm_id: vm.id.clone(),
            run_id: run_id.to_string(),
        })?;
        if let Some(run) = state.runs.get_mut(run_id) {
            if matches!(run.state, VerifyState::Queued | VerifyState::Running) {
                (run.state, run.stopped) = (VerifyState::Done, true);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::VerifyResult;
    use crate::machine::VmKind;

    fn vm() -> VmSpec {
        VmSpec {
            id: "01J9ZK3Q4R5S6T7V8W9XYZABCD".to_string(),
            user_id: "user".to_string(),
            kind: VmKind::Shared,
            agent_id: None,
            image_version: "base-1".to_string(),
            size: None,
            fresh_root: false,
        }
    }

    fn spec(run_id: &str) -> VerifySpec {
        VerifySpec {
            agent_id: "agent".into(),
            run_id: run_id.into(),
            repo_path: "~/repo".into(),
            commit_sha: "abc".into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn a_new_run_is_queued_a_known_one_answers_its_state_and_an_unknown_is_unknown() {
        let fake = FakeDesktopDriver::new();
        let queued = fake.start_verify(&vm(), &spec("r1")).await.unwrap();
        assert_eq!(queued, VerifyState::Queued);
        let unknown = fake.get_verify(&vm(), "r2").await.unwrap();
        assert_eq!(unknown.state, VerifyState::Unknown);

        let result = VerifyResult {
            id: "test".into(),
            exit_code: 1,
            duration_ms: 5,
            output_tail: "failed".into(),
            timed_out: false,
            ran: true,
            script_sha256: "ab12".into(),
            report: b"ok".to_vec(),
            ..Default::default()
        };
        let status = VerifyStatus {
            results: vec![result],
            ..bare(VerifyState::Running)
        };
        fake.set_verify_status("r1", status.clone());
        let again = fake.start_verify(&vm(), &spec("r1")).await.unwrap();
        assert_eq!(again, VerifyState::Running);
        assert_eq!(fake.get_verify(&vm(), "r1").await.unwrap(), status);
    }

    #[tokio::test]
    async fn stop_ends_a_running_run_and_every_call_is_recorded_even_when_failing() {
        let fake = FakeDesktopDriver::new();
        fake.start_verify(&vm(), &spec("r1")).await.unwrap();
        fake.stop_verify(&vm(), "r1").await.unwrap();
        let stopped = fake.get_verify(&vm(), "r1").await.unwrap();
        assert_eq!((stopped.state, stopped.stopped), (VerifyState::Done, true));

        fake.fail_verify(Some("verify_failed"));
        let err = fake.stop_verify(&vm(), "r1").await.unwrap_err();
        assert_eq!(err.message(), "verify_failed");
        let vm_id = vm().id;
        let calls = [
            VerifyCall::Start {
                vm_id: vm_id.clone(),
                spec: spec("r1"),
            },
            VerifyCall::Stop {
                vm_id: vm_id.clone(),
                run_id: "r1".into(),
            },
            VerifyCall::Get {
                vm_id: vm_id.clone(),
                run_id: "r1".into(),
            },
            VerifyCall::Stop {
                vm_id,
                run_id: "r1".into(),
            },
        ];
        assert_eq!(fake.verify_calls(), calls);
    }
}
