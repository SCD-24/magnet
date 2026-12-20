use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    self as pb, GetVerifyRequest, GetVerifyResponse, StartVerifyRequest, StopVerifyRequest,
    VerifyCheckResult, VerifyCommand,
};

use super::workspace::{bounded, daemon_refusal};
use super::GrpcDesktopDriver;
use crate::driver::{DriverError, VmSpec};

pub const VERIFY_CALL_DEADLINE_S: u64 = 30;

const VERIFY_DEADLINE: &str = "vm-daemon: verify deadline exceeded";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyState {
    Queued,
    Running,
    Done,
    Lost,
    Unknown,
}

impl VerifyState {
    fn of(state: pb::VerifyState) -> Self {
        match state {
            pb::VerifyState::Queued => Self::Queued,
            pb::VerifyState::Running => Self::Running,
            pb::VerifyState::Done => Self::Done,
            pb::VerifyState::Lost => Self::Lost,
            pb::VerifyState::Unspecified | pb::VerifyState::Unknown => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifyCheck {
    pub id: String,
    pub command: String,
    pub timeout_s: u32,
    pub expected_script_sha256: String,
    pub report_path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifySpec {
    pub agent_id: String,
    pub run_id: String,
    pub repo_path: String,
    pub commit_sha: String,
    pub setup: Option<(String, u32)>,
    pub expected_script_sha256: String,
    pub resolve_only: bool,
    pub checks: Vec<VerifyCheck>,
    pub cache_key: String,
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Clone, Default, PartialEq, Eq)]
pub struct VerifyResult {
    pub id: String,
    pub exit_code: i32,
    pub duration_ms: i64,
    pub output_tail: String,
    pub timed_out: bool,
    pub ran: bool,
    pub script_text: String,
    pub script_sha256: String,
    pub script_changed: bool,
    pub report: Vec<u8>,
    pub report_truncated: bool,
}

impl std::fmt::Debug for VerifyResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VerifyResult")
            .field("id", &self.id)
            .field("exit_code", &self.exit_code)
            .field("duration_ms", &self.duration_ms)
            .field("output_bytes", &self.output_tail.len())
            .field("timed_out", &self.timed_out)
            .field("ran", &self.ran)
            .field("script_bytes", &self.script_text.len())
            .field("script_sha256", &self.script_sha256)
            .field("script_changed", &self.script_changed)
            .field("report_bytes", &self.report.len())
            .field("report_truncated", &self.report_truncated)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyStatus {
    pub state: VerifyState,
    pub setup: Option<VerifyResult>,
    pub results: Vec<VerifyResult>,
    pub stopped: bool,
    pub error: String,
}

#[async_trait]
pub trait VerifyDriver: Send + Sync {
    async fn start_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError>;
    async fn start_checked_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError>;
    async fn get_verify(&self, vm: &VmSpec, run_id: &str) -> Result<VerifyStatus, DriverError>;
    async fn stop_verify(&self, vm: &VmSpec, run_id: &str) -> Result<(), DriverError>;
}

fn start_request(spec: &VerifySpec) -> StartVerifyRequest {
    let setup = spec
        .setup
        .as_ref()
        .map(|(command, timeout_s)| VerifyCommand {
            command: command.clone(),
            timeout_s: *timeout_s,
            expected_script_sha256: spec.expected_script_sha256.clone(),
        });
    let checks = spec.checks.iter().map(|c| pb::VerifyCheck {
        id: c.id.clone(),
        command: c.command.clone(),
        timeout_s: c.timeout_s,
        expected_script_sha256: c.expected_script_sha256.clone(),
        report_path: c.report_path.clone(),
    });
    StartVerifyRequest {
        agent_id: spec.agent_id.clone(),
        run_id: spec.run_id.clone(),
        repo_path: spec.repo_path.clone(),
        commit_sha: spec.commit_sha.clone(),
        setup,
        checks: checks.collect(),
        cache_key: spec.cache_key.clone(),
        resolve_only: spec.resolve_only,
    }
}

fn result_of(r: VerifyCheckResult) -> VerifyResult {
    VerifyResult {
        id: r.id,
        exit_code: r.exit_code,
        duration_ms: r.duration_ms,
        output_tail: r.output_tail,
        timed_out: r.timed_out,
        ran: r.ran,
        script_text: r.script_text,
        script_sha256: r.script_sha256,
        script_changed: r.script_changed,
        report: r.report,
        report_truncated: r.report_truncated,
    }
}

fn status_of(r: GetVerifyResponse) -> VerifyStatus {
    VerifyStatus {
        state: VerifyState::of(r.state()),
        setup: r.setup.map(result_of),
        results: r.results.into_iter().map(result_of).collect(),
        stopped: r.stopped,
        error: r.error,
    }
}

#[async_trait]
impl VerifyDriver for GrpcDesktopDriver {
    async fn start_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError> {
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.start_verify(start_request(spec)).await;
            answer.map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(VERIFY_CALL_DEADLINE_S, VERIFY_DEADLINE, call).await?;
        Ok(VerifyState::of(answer.into_inner().state()))
    }

    async fn start_checked_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError> {
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.start_checked_verify(start_request(spec)).await;
            answer.map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(VERIFY_CALL_DEADLINE_S, VERIFY_DEADLINE, call).await?;
        Ok(VerifyState::of(answer.into_inner().state()))
    }

    async fn get_verify(&self, vm: &VmSpec, run_id: &str) -> Result<VerifyStatus, DriverError> {
        let request = GetVerifyRequest {
            run_id: run_id.to_string(),
        };
        let call = async {
            let mut client = self.client(vm).await?;
            client
                .get_verify(request)
                .await
                .map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(VERIFY_CALL_DEADLINE_S, VERIFY_DEADLINE, call).await?;
        Ok(status_of(answer.into_inner()))
    }

    async fn stop_verify(&self, vm: &VmSpec, run_id: &str) -> Result<(), DriverError> {
        let request = StopVerifyRequest {
            run_id: run_id.to_string(),
        };
        let call = async {
            let mut client = self.client(vm).await?;
            client
                .stop_verify(request)
                .await
                .map_err(|s| daemon_refusal(&s))
        };
        bounded(VERIFY_CALL_DEADLINE_S, VERIFY_DEADLINE, call).await?;
        Ok(())
    }
}
