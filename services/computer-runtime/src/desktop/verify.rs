//! The seam for verify runs: the daemon builds a tree of a repository at one commit, runs a setup
//! command and then each check, and keeps the results to be asked for. No call takes an action
//! token; only the Computer Runtime may make them.

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    self as pb, GetVerifyRequest, GetVerifyResponse, StartVerifyRequest, StopVerifyRequest,
    VerifyCheckResult, VerifyCommand,
};

use super::workspace::{bounded, daemon_refusal};
use super::GrpcDesktopDriver;
use crate::driver::{DriverError, VmSpec};

/// How long one verify call may take, dial included: the daemon only queues, reads or stops a run,
/// and the run itself goes on without the call.
pub const VERIFY_CALL_DEADLINE_S: u64 = 30;

/// The driver error of a verify call that passed its deadline.
const VERIFY_DEADLINE: &str = "vm-daemon: verify deadline exceeded";

/// The state of a verify run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyState {
    /// Accepted, not started yet.
    Queued,
    /// Building its tree or running setup or a check.
    Running,
    /// Finished, stopped or failed to start; the results are final.
    Done,
    /// The daemon knew the run but lost it (a restart) before it finished.
    Lost,
    /// The daemon does not know the run, or answered a state this runtime does not know.
    Unknown,
}

impl VerifyState {
    /// The state of the wire value `state`; an unspecified or unknown one is [`Self::Unknown`].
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

/// One check of a verify run.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifyCheck {
    /// The check's id, as its result reports it.
    pub id: String,
    /// The shell command it runs.
    pub command: String,
    /// How long it may run, in seconds.
    pub timeout_s: u32,
    /// The sha256 (hex) the check's resolved script must have for it to run; empty for any.
    /// Only a checked start honours it.
    pub expected_script_sha256: String,
    /// A path relative to the tree whose file is returned after the check as its report; empty
    /// for none. Only a checked start honours it.
    pub report_path: String,
}

/// What a verify run builds and runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifySpec {
    /// The agent whose home holds the repository (ULID).
    pub agent_id: String,
    /// The run (ULID); idempotency key.
    pub run_id: String,
    /// A `~/` path of a git repository in the agent's home.
    pub repo_path: String,
    /// The commit the run's tree is built at.
    pub commit_sha: String,
    /// The setup command and its timeout in seconds, run before the checks; `None` for none.
    pub setup: Option<(String, u32)>,
    /// The sha256 (hex) the setup's resolved script must have, else nothing runs; empty for any.
    /// Only a checked start honours it.
    pub expected_script_sha256: String,
    /// Whether the run only builds its tree and resolves every check's script, running nothing.
    /// Only a checked start honours it.
    pub resolve_only: bool,
    /// The checks, run in order.
    pub checks: Vec<VerifyCheck>,
    /// The key of the daemon's build cache the run may reuse.
    pub cache_key: String,
}

/// How one command of a verify run ended.
// The four flags mirror the wire message's independent facts about one command.
#[allow(clippy::struct_excessive_bools)]
#[derive(Clone, Default, PartialEq, Eq)]
pub struct VerifyResult {
    /// The check's id; empty for the setup.
    pub id: String,
    /// The command's exit code.
    pub exit_code: i32,
    /// How long it ran, in milliseconds.
    pub duration_ms: i64,
    /// The last lines of its output: repository text, never logged.
    pub output_tail: String,
    /// Whether it ran past its timeout.
    pub timed_out: bool,
    /// Whether it ran at all.
    pub ran: bool,
    /// The text of the script its command resolved to in the tree: repository text, never
    /// logged. Set by a checked start only.
    pub script_text: String,
    /// The sha256 (hex) of the resolved script; empty when the command resolves to no script.
    pub script_sha256: String,
    /// Whether the resolved script differed from the expected hash, so the command did not run.
    pub script_changed: bool,
    /// The check's report file: repository content, never logged.
    pub report: Vec<u8>,
    /// Whether the report was cut by the daemon's size limits.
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

/// A verify run's state and its results so far.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyStatus {
    /// The run's state.
    pub state: VerifyState,
    /// How the setup ended; `None` when the run has none or it has not ended.
    pub setup: Option<VerifyResult>,
    /// One per check that ended, in request order.
    pub results: Vec<VerifyResult>,
    /// Whether the run was stopped.
    pub stopped: bool,
    /// The daemon's fixed code when the run could not build its tree or start; empty otherwise.
    pub error: String,
}

/// Starts, reads and stops verify runs.
#[async_trait]
pub trait VerifyDriver: Send + Sync {
    /// Starts the run `spec` names on `vm` and answers its state, within
    /// [`VERIFY_CALL_DEADLINE_S`]. Idempotent on `spec.run_id`: a known run answers its state.
    async fn start_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError>;
    /// As [`Self::start_verify`], through the daemon's checked start, which honours the spec's
    /// expected script hashes, `resolve_only` and report paths. A daemon without it refuses with
    /// `UNIMPLEMENTED`, surfaced as the error text `vm-daemon: <code>: <message>`.
    async fn start_checked_verify(
        &self,
        vm: &VmSpec,
        spec: &VerifySpec,
    ) -> Result<VerifyState, DriverError>;
    /// The state and results of run `run_id` on `vm`, within [`VERIFY_CALL_DEADLINE_S`]; a run the
    /// daemon does not know is [`VerifyState::Unknown`].
    async fn get_verify(&self, vm: &VmSpec, run_id: &str) -> Result<VerifyStatus, DriverError>;
    /// Stops run `run_id` on `vm`, within [`VERIFY_CALL_DEADLINE_S`]. Idempotent: a finished or
    /// unknown run is left alone.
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
