mod channel_cache;
mod deadline;
mod dial;
mod fake;
mod fake_programs;
mod grpc;
mod packages;
mod post_restore;
mod programs;
mod repo_facts;
mod verify;
mod workspace;

#[cfg(test)]
mod answered_tests;
#[cfg(test)]
use grpc::daemon_answered_failure;

use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use tokio::sync::mpsc;

use crate::driver::{DriverError, VmSpec};
use crate::execute::MAX_RESULT_BYTES;
use crate::packages::DebEntry;

pub use crate::driver::firecracker::transport::VsockDialer;
pub use deadline::START_PROGRAM_DEADLINE_S;
pub use dial::{DaemonDialer, TransportDialer, UrlDialer, VM_ID_PLACEHOLDER};
pub use fake::{
    fake_user, DesktopCall, FakeDesktopDriver, FakeInput, RepoFactsCall, VerifyCall, WorkspaceCall,
    FAKE_BASE_SHA, FAKE_EXEC_RESULT, FAKE_INSTALL_RESULT, FAKE_SCREENSHOT_RESULT,
    FAKE_UI_TREE_RESULT,
};
pub use fake_programs::{
    FAKE_PROGRAM_LIST_RESULT, FAKE_PROGRAM_LOGS_RESULT, FAKE_PROGRAM_RESULT,
    FAKE_PROGRAM_STOP_RESULT,
};
pub use grpc::GrpcDesktopDriver;
pub use packages::{
    PackageCheck, PackageDriver, Reinstall, ReinstallError, CHECK_DEADLINE_S,
    MAX_PACKAGES_PER_CALL, REINSTALL_DEADLINE_S, REINSTALL_PACKAGES_PER_CALL,
};
pub use programs::{
    ProgramDriver, ProgramExit, ProgramLogMark, ProgramStarted, ScratchAnswer,
    CLEAR_SCRATCH_DEADLINE_S, LIST_PROGRAMS_DEADLINE_S, STOP_PROGRAMS_DEADLINE_S,
};
pub use repo_facts::{RepoFacts, RepoFactsDriver, RepoFactsRequest, REPO_FACTS_DEADLINE_S};
pub use verify::{
    VerifyCheck, VerifyDriver, VerifyResult, VerifySpec, VerifyState, VerifyStatus,
    VERIFY_CALL_DEADLINE_S,
};
pub use workspace::{
    FinishedWorkspace, MergeBranch, MergeOutcome, MergeRequest, MergeTarget, MergedWorkspace,
    MergedWorkspaces, PreparedWorkspace, WorkspaceDriver, WorkspaceRequest,
    FINISH_WORKSPACE_DEADLINE_S, MERGE_WORKSPACES_DEADLINE_S, PREPARE_WORKSPACE_DEADLINE_S,
};

pub const STREAM_BUFFER: usize = 32;
pub const FAKE_RFB_BANNER: &[u8] = b"RFB 003.008\n";
pub const SET_CLOCK_DEADLINE: Duration = Duration::from_secs(2);
pub const POST_RESTORE_DEADLINE: Duration = Duration::from_secs(4);
pub const SYNC_FILESYSTEMS_DEADLINE: Duration = Duration::from_secs(12);

const RESPONSE_FRAMING_HEADROOM: usize = 64 * 1024;
const MAX_DAEMON_RESPONSE_BYTES: usize = MAX_RESULT_BYTES + RESPONSE_FRAMING_HEADROOM;

const HELD_BY_USER: &str = "control_held_by_user";
const DISPLAY_MISMATCH: &str = "display_mismatch";
const TOKEN_REFUSAL_PREFIX: &str = "token_";
const DESKTOP_FAILED: &str = "desktop_failed";
const CALLER_NOT_ALLOWED: &str = "caller_not_allowed";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputError {
    HeldByUser,
    Rejected,
    TokenRefused,
    DisplayMismatch,
    Failed(DriverError),
    Driver(DriverError),
}

#[derive(Clone, Default, PartialEq, Eq)]
pub struct AgentOutput {
    pub result: Vec<u8>,
    pub content_type: String,
    pub installed_debs: Vec<DebEntry>,
}

impl std::fmt::Debug for AgentOutput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentOutput")
            .field("bytes", &self.result.len())
            .field("content_type", &self.content_type)
            .field("installed_debs", &self.installed_debs.len())
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum ToDesktop {
    Data(Vec<u8>),
    ControlToken(String),
}

impl std::fmt::Debug for ToDesktop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Data(data) => f.debug_tuple("Data").field(&data.len()).finish(),
            Self::ControlToken(_) => f.write_str("ControlToken(..)"),
        }
    }
}

#[derive(Debug)]
pub struct DesktopStream {
    pub to_desktop: mpsc::Sender<ToDesktop>,
    pub from_desktop: mpsc::Receiver<Vec<u8>>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct AgentInput {
    pub agent_id: String,
    pub display: i32,
    pub kind: String,
    pub args: Vec<String>,
    pub execution_token: String,
    pub tool_ref: String,
    pub arguments: Vec<u8>,
    pub destination: String,
    pub credential_handle: String,
}

impl std::fmt::Debug for AgentInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentInput")
            .field("agent_id", &self.agent_id)
            .field("display", &self.display)
            .field("kind", &self.kind)
            .field("tool_ref", &self.tool_ref)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockOutcome {
    Answered { applied: bool },
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuestIdentity {
    Valid,
    Expiring,
    Expired,
    Unreadable,
    Unknown,
}

impl GuestIdentity {
    #[must_use]
    pub fn due(self) -> bool {
        matches!(self, Self::Expiring | Self::Expired)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostRestoreOutcome {
    Answered {
        clock_applied: bool,
        identity: GuestIdentity,
        relay_connections_reset: u32,
    },
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopSpec {
    pub agent_id: String,
    pub display: i32,
    pub shared_enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopHandle {
    pub user: String,
    pub display: i32,
    pub vnc_socket: String,
}

#[async_trait]
pub trait DesktopDriver:
    PackageDriver + ProgramDriver + WorkspaceDriver + VerifyDriver + RepoFactsDriver + Send + Sync
{
    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError>;
    async fn stop(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError>;
    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError>;
    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError>;
    async fn agent_input(&self, vm: &VmSpec, input: &AgentInput)
        -> Result<AgentOutput, InputError>;
    async fn ready(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn set_clock(&self, vm: &VmSpec, now: SystemTime) -> Result<ClockOutcome, DriverError>;
    async fn post_restore(
        &self,
        vm: &VmSpec,
        now: SystemTime,
    ) -> Result<PostRestoreOutcome, DriverError>;
    async fn sync_filesystems(&self, vm: &VmSpec) -> Result<(), DriverError>;
    fn forget(&self, vm_id: &str);
}
