//! The seam to the in-VM daemon's per-agent desktops. `GrpcDesktopDriver` calls the VM
//! daemon's mTLS `Desktop` service; `FakeDesktopDriver` is the in-memory test double.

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

/// Chunks buffered in each direction of a desktop stream.
pub const STREAM_BUFFER: usize = 32;
/// What the fake desktop sends first: an RFB protocol version banner.
pub const FAKE_RFB_BANNER: &[u8] = b"RFB 003.008\n";
/// How long setting a guest's clock may take, retry included; the bring-up goes on without it.
pub const SET_CLOCK_DEADLINE: Duration = Duration::from_secs(2);
/// How long the post-restore hook of a guest may take, retry included: a clock set, a certificate
/// read and a relay reset, all local to the guest. The bring-up goes on without it.
pub const POST_RESTORE_DEADLINE: Duration = Duration::from_secs(4);
/// How long syncing a guest's filesystems may take, dial included: the daemon's own 10 s bound on
/// `sync` and 2 s for its answer to travel back.
pub const SYNC_FILESYSTEMS_DEADLINE: Duration = Duration::from_secs(12);

/// Bytes a daemon response may hold beyond [`MAX_RESULT_BYTES`] of output: its other fields and
/// the protobuf framing. Without it an output at the cap would fail to decode after it ran.
const RESPONSE_FRAMING_HEADROOM: usize = 64 * 1024;
/// Largest daemon response the client decodes (tonic's default is 4 MiB, below this).
const MAX_DAEMON_RESPONSE_BYTES: usize = MAX_RESULT_BYTES + RESPONSE_FRAMING_HEADROOM;

/// The daemon's refusal message while the user holds the agent's input lock.
const HELD_BY_USER: &str = "control_held_by_user";
/// The daemon's refusal message when the input names a display that is not the agent's desktop.
const DISPLAY_MISMATCH: &str = "display_mismatch";
/// Prefix of the daemon's refusal messages for the action token.
const TOKEN_REFUSAL_PREFIX: &str = "token_";
/// The daemon's answer when its own work on an input failed.
const DESKTOP_FAILED: &str = "desktop_failed";
/// The daemon's refusal of a caller other than this runtime.
const CALLER_NOT_ALLOWED: &str = "caller_not_allowed";

/// Why the daemon did not carry out an agent input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputError {
    /// The user holds the agent's input lock; nothing was sent to the desktop.
    HeldByUser,
    /// The daemon rejected the input as malformed.
    Rejected,
    /// The daemon refused the action token (`FAILED_PRECONDITION` `token_*`).
    TokenRefused,
    /// The display is not the one of the agent's running desktop (`FAILED_PRECONDITION`
    /// `display_mismatch`); nothing was sent to the desktop.
    DisplayMismatch,
    /// The daemon answered that the input failed; it ended there and can land no more.
    Failed(DriverError),
    /// No answer of the daemon's own: it could not be reached, or the call broke or passed its
    /// deadline. The input may still have run.
    Driver(DriverError),
}

/// What the daemon returned for one agent input: the output of `exec`, `ui_tree`, `screenshot`,
/// `wait_for` or `set_value`, else empty. Untrusted; never stored, only passed to the caller.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct AgentOutput {
    /// The output bytes.
    pub result: Vec<u8>,
    /// Media type of `result`; empty when `result` is empty.
    pub content_type: String,
    /// The `.deb`s a clean `exec_root` installed; for the package record only, never shown.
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

/// What the viewer sends toward an agent's desktop, in order.
#[derive(Clone, PartialEq, Eq)]
pub enum ToDesktop {
    /// Bytes for the VNC socket.
    Data(Vec<u8>),
    /// The Policy Guard's control token, which lets the daemon pass this stream's input while
    /// the user holds the lock. Never inspected or logged here.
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

/// A byte relay to one agent's VNC socket. Dropping `to_desktop` closes the desktop side;
/// `from_desktop` ends when the desktop closes.
#[derive(Debug)]
pub struct DesktopStream {
    /// Bytes and control tokens for the desktop.
    pub to_desktop: mpsc::Sender<ToDesktop>,
    /// Bytes from the desktop.
    pub from_desktop: mpsc::Receiver<Vec<u8>>,
}

/// One input for an agent's desktop, with the authorization the daemon re-checks: the Policy
/// Guard's action token and the Action Hash inputs it binds.
#[derive(Clone, PartialEq, Eq)]
pub struct AgentInput {
    /// The agent (ULID).
    pub agent_id: String,
    /// X display number of the agent's desktop.
    pub display: i32,
    /// The daemon's input kind, as [`token_verify::input::input_of`] derives it.
    pub kind: String,
    /// The kind's arguments, as the daemon defines them.
    pub args: Vec<String>,
    /// The Policy Guard's action token for exactly this input. Never logged.
    pub execution_token: String,
    /// Pinned tool reference.
    pub tool_ref: String,
    /// The canonical argument bytes as proposed. Never logged.
    pub arguments: Vec<u8>,
    /// Destination as proposed.
    pub destination: String,
    /// Credential handle as proposed.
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

/// What a `set_clock` found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockOutcome {
    /// The daemon took the time; `applied` is false when its clock was already close enough.
    Answered {
        /// Whether the daemon stepped its clock.
        applied: bool,
    },
    /// The daemon predates `SetClock` (an older guest image): its clock is left as it is.
    Unsupported,
}

/// The state of a guest's own leaf certificate (its SVID) as its daemon judged it against the
/// clock it was just given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuestIdentity {
    /// Valid for longer than the renewal margin.
    Valid,
    /// Valid, but expires within the renewal margin.
    Expiring,
    /// Expired or not valid yet: peers refuse the guest's mTLS until a cold boot renews it.
    Expired,
    /// The daemon could not read its certificate.
    Unreadable,
    /// The daemon sent no state this runtime knows.
    Unknown,
}

impl GuestIdentity {
    /// Whether the guest must be cold-booted soon to get a new identity.
    #[must_use]
    pub fn due(self) -> bool {
        matches!(self, Self::Expiring | Self::Expired)
    }
}

/// What a `post_restore` found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostRestoreOutcome {
    /// The daemon ran the hook.
    Answered {
        /// Whether the daemon stepped its clock.
        clock_applied: bool,
        /// Its leaf certificate against the clock just set.
        identity: GuestIdentity,
        /// How many relayed egress connections it closed.
        relay_connections_reset: u32,
    },
    /// The daemon predates `PostRestore` (an older guest image): nothing was done.
    Unsupported,
}

/// What the daemon must bring up for one agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopSpec {
    /// The agent (ULID).
    pub agent_id: String,
    /// X display number from `computer.desktop.display`.
    pub display: i32,
    /// Whether the VM's agents may use `/shared`.
    pub shared_enabled: bool,
}

/// A running desktop, as reported by the daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopHandle {
    /// Linux user the desktop runs as.
    pub user: String,
    /// X display number.
    pub display: i32,
    /// Absolute path of the VNC unix socket inside the VM.
    pub vnc_socket: String,
}

/// Starts and stops agent desktops inside a VM. Operations must be idempotent.
#[async_trait]
pub trait DesktopDriver:
    PackageDriver + ProgramDriver + WorkspaceDriver + VerifyDriver + RepoFactsDriver + Send + Sync
{
    /// Makes the agent's desktop exist and run.
    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError>;
    /// Stops the agent's desktop; its user and home stay.
    async fn stop(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError>;
    /// Opens a byte relay to the agent's running desktop (its VNC socket), forwarding control
    /// tokens in order with the bytes.
    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError>;
    /// Tells the daemon whether the user holds the agent's input lock, so it refuses the
    /// agent's input meanwhile.
    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError>;
    /// Performs one input action on the agent's desktop, once the daemon has checked its token,
    /// and returns what the daemon answered with.
    async fn agent_input(&self, vm: &VmSpec, input: &AgentInput)
        -> Result<AgentOutput, InputError>;
    /// Waits until the VM's daemon completes an mTLS call, so a VM is RUNNING only once its
    /// desktops can be reached. An error when it does not within the driver's cap.
    async fn ready(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Sets the guest's clock to `now`, the host's clock when the call is made, within
    /// [`SET_CLOCK_DEADLINE`]. The lifecycle calls it once the daemon is ready on every bring-up.
    async fn set_clock(&self, vm: &VmSpec, now: SystemTime) -> Result<ClockOutcome, DriverError>;
    /// Runs the daemon's post-restore hook with the host's clock `now`, within
    /// [`POST_RESTORE_DEADLINE`]: the guest clock is set as by `set_clock`, its leaf certificate
    /// checked, its relayed egress connections closed and its `/shared` sync woken. The lifecycle
    /// calls it instead of `set_clock` once the daemon of a guest restored from a snapshot is ready.
    async fn post_restore(
        &self,
        vm: &VmSpec,
        now: SystemTime,
    ) -> Result<PostRestoreOutcome, DriverError>;
    /// Flushes every guest filesystem of `vm` to its disk within [`SYNC_FILESYSTEMS_DEADLINE`],
    /// so a pause or reset that follows leaves no file half-written. The lifecycle treats a
    /// failure as best effort: it logs it and goes on.
    async fn sync_filesystems(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Drops what the driver keeps open to VM `vm_id`'s daemon. The lifecycle calls it whenever
    /// that guest is replaced or stops running, so no call reaches a new guest on an old channel.
    fn forget(&self, vm_id: &str);
}
