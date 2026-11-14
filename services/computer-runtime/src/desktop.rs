//! The seam to the in-VM daemon's per-agent desktops. `GrpcDesktopDriver` calls the VM
//! daemon's mTLS `Desktop` service; `FakeDesktopDriver` is the in-memory test double.

mod channel_cache;
mod deadline;
mod dial;
mod fake;
mod fake_programs;
mod flush;
mod packages;
mod programs;

#[cfg(test)]
mod answered_tests;

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, EnsureDesktopRequest, InstalledDeb, SetClockRequest, SetControlRequest,
    StopDesktopRequest, StreamDesktopRequest, SyncFilesystemsRequest,
};
use service_kit::mtls::MtlsConfig;
use token_verify::keys::KeyState;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::StreamExt;
use tonic::transport::Channel;

use crate::driver::{DriverError, VmSpec};
use crate::execute::MAX_RESULT_BYTES;
use crate::packages::DebEntry;
use channel_cache::{publish_keys, ChannelCache};

pub use deadline::START_PROGRAM_DEADLINE_S;
pub use dial::{DaemonDialer, UrlDialer, VsockDialer, VM_ID_PLACEHOLDER};
pub use fake::{
    fake_user, DesktopCall, FakeDesktopDriver, FakeInput, FAKE_EXEC_RESULT, FAKE_INSTALL_RESULT,
    FAKE_SCREENSHOT_RESULT, FAKE_UI_TREE_RESULT,
};
pub use fake_programs::{
    FAKE_PROGRAM_LIST_RESULT, FAKE_PROGRAM_LOGS_RESULT, FAKE_PROGRAM_RESULT,
    FAKE_PROGRAM_STOP_RESULT,
};
pub use flush::{FlushDriver, FlushOutcome, FlushReport, FLUSH_SHARED_DEADLINE_S};
pub use packages::{
    PackageCheck, PackageDriver, Reinstall, ReinstallError, CHECK_DEADLINE_S,
    MAX_PACKAGES_PER_CALL, REINSTALL_DEADLINE_S, REINSTALL_PACKAGES_PER_CALL,
};
pub use programs::{
    ProgramDriver, ProgramExit, ProgramStarted, LIST_PROGRAMS_DEADLINE_S, STOP_PROGRAMS_DEADLINE_S,
};

/// Chunks buffered in each direction of a desktop stream.
pub const STREAM_BUFFER: usize = 32;
/// What the fake desktop sends first: an RFB protocol version banner.
pub const FAKE_RFB_BANNER: &[u8] = b"RFB 003.008\n";
/// How long setting a guest's clock may take, retry included; the bring-up goes on without it.
pub const SET_CLOCK_DEADLINE: Duration = Duration::from_secs(2);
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

fn deb_of(d: InstalledDeb) -> DebEntry {
    DebEntry {
        package: d.package,
        version: d.version,
        path: d.path,
        sha256: d.sha256,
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
pub trait DesktopDriver: PackageDriver + ProgramDriver + FlushDriver + Send + Sync {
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
    /// Flushes every guest filesystem of `vm` to its disk within [`SYNC_FILESYSTEMS_DEADLINE`],
    /// so a pause or reset that follows leaves no file half-written. The lifecycle treats a
    /// failure as best effort: it logs it and goes on.
    async fn sync_filesystems(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Drops what the driver keeps open to VM `vm_id`'s daemon. The lifecycle calls it whenever
    /// that guest is replaced or stops running, so no call reaches a new guest on an old channel.
    fn forget(&self, vm_id: &str);
}

/// Talks to the VM daemon of each VM over mTLS. Desktop starts, control locks, key pushes and
/// inputs share one cached channel per VM (`channel_cache`); every other call dials its own.
pub struct GrpcDesktopDriver {
    dialer: Arc<dyn DaemonDialer>,
    keys: Arc<KeyState>,
    ready_wait: dial::ReadyWait,
    channels: ChannelCache,
    /// VMs whose daemon answered `SetClock` with UNIMPLEMENTED, so that is logged once per VM
    /// until `forget` drops it (the lifecycle forgets a VM on every bring-up).
    clock_unsupported: Mutex<HashSet<String>>,
}

impl GrpcDesktopDriver {
    /// Dials the daemon by URL: `url_template` is its gRPC URL with `{vm_id}` standing for the
    /// VM id and `tls_domain` the server name its certificate must carry (a [`UrlDialer`]).
    /// Each input is preceded by a push of `keys` (the key set the Policy Guard published to
    /// this runtime), and so are each desktop stream and each control token on it.
    #[must_use]
    pub fn new(
        tls: MtlsConfig,
        url_template: String,
        tls_domain: String,
        keys: Arc<KeyState>,
    ) -> Self {
        let dialer = UrlDialer::new(tls, url_template, tls_domain);
        Self::with_dialer(Arc::new(dialer), keys)
    }

    /// Reaches each VM's daemon through `dialer`; `keys` as in [`Self::new`]. `ready` waits
    /// up to [`crate::config::DEFAULT_VM_READY_TIMEOUT_SECS`].
    #[must_use]
    pub fn with_dialer(dialer: Arc<dyn DaemonDialer>, keys: Arc<KeyState>) -> Self {
        Self {
            dialer,
            keys,
            ready_wait: dial::ReadyWait::default(),
            channels: ChannelCache::default(),
            clock_unsupported: Mutex::default(),
        }
    }

    /// Makes `ready` give up after `cap`.
    #[must_use]
    pub fn with_ready_timeout(mut self, cap: Duration) -> Self {
        self.ready_wait.cap = cap;
        self
    }

    async fn client(&self, vm: &VmSpec) -> Result<DesktopClient<Channel>, DriverError> {
        Ok(desktop_client(self.dialer.connect(vm).await?))
    }

    /// Notes that the daemon of `vm_id` has no `SetClock`; logged the first time per VM only.
    fn clock_unsupported(&self, vm_id: &str) -> ClockOutcome {
        let mut seen = self
            .clock_unsupported
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if seen.insert(vm_id.to_string()) {
            tracing::debug!(
                vm_id,
                "vm-daemon has no SetClock: guest clock left as it is"
            );
        }
        ClockOutcome::Unsupported
    }
}

/// `now` in nanoseconds since the Unix epoch, as `SetClock` takes it.
fn unix_nanos(now: SystemTime) -> Result<i64, DriverError> {
    let since = now
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DriverError::new("host clock before the Unix epoch"))?;
    i64::try_from(since.as_nanos()).map_err(|_| DriverError::new("host clock past the year 2262"))
}

/// Whether `s` is the daemon's own failure answer. The code alone cannot tell: tonic's client makes
/// `INTERNAL` and `PERMISSION_DENIED` itself out of an HTTP/2 error such as a dropped connection,
/// after which the input may still land.
fn daemon_answered_failure(s: &tonic::Status) -> bool {
    matches!(
        (s.code(), s.message()),
        (tonic::Code::Internal, DESKTOP_FAILED)
            | (tonic::Code::PermissionDenied, CALLER_NOT_ALLOWED)
    )
}

/// A `Desktop` client on `channel` that decodes responses up to [`MAX_DAEMON_RESPONSE_BYTES`].
fn desktop_client(channel: Channel) -> DesktopClient<Channel> {
    DesktopClient::new(channel).max_decoding_message_size(MAX_DAEMON_RESPONSE_BYTES)
}

/// The driver error of a call the daemon answered with `s`, or that failed with it.
fn daemon_error(s: &tonic::Status) -> DriverError {
    DriverError::new(format!("vm-daemon: {}", s.code()))
}

/// What a failed `AgentInput` call means: the daemon's refusals and failure answers, else no
/// answer of the daemon's own (the input may still have run).
fn input_error(s: &tonic::Status) -> InputError {
    let (code, message) = (s.code(), s.message());
    match code {
        tonic::Code::FailedPrecondition if message == HELD_BY_USER => InputError::HeldByUser,
        tonic::Code::FailedPrecondition if message == DISPLAY_MISMATCH => {
            tracing::warn!("vm-daemon refused the input: display_mismatch");
            InputError::DisplayMismatch
        }
        tonic::Code::FailedPrecondition if message.starts_with(TOKEN_REFUSAL_PREFIX) => {
            tracing::warn!(reason = message, "vm-daemon refused the action token");
            InputError::TokenRefused
        }
        tonic::Code::InvalidArgument => InputError::Rejected,
        _ if daemon_answered_failure(s) => InputError::Failed(daemon_error(s)),
        _ => InputError::Driver(daemon_error(s)),
    }
}

/// Forwards the viewer's side of a desktop stream to the daemon until `to_rx` closes or the
/// stream does, re-pushing the key set before each control token so the token's key is known.
async fn pump_to_daemon(
    keys: Arc<KeyState>,
    channel: Channel,
    mut to_rx: mpsc::Receiver<ToDesktop>,
    out: mpsc::Sender<StreamDesktopRequest>,
) {
    while let Some(item) = to_rx.recv().await {
        let (data, control_token) = match item {
            ToDesktop::Data(data) => (data, String::new()),
            ToDesktop::ControlToken(token) => {
                publish_keys(&keys, channel.clone()).await;
                (Vec::new(), token)
            }
        };
        let req = StreamDesktopRequest {
            agent_id: String::new(),
            data,
            control_token,
        };
        if out.send(req).await.is_err() {
            break;
        }
    }
}

#[async_trait]
impl DesktopDriver for GrpcDesktopDriver {
    async fn ready(&self, vm: &VmSpec) -> Result<(), DriverError> {
        dial::wait_ready(self.dialer.as_ref(), vm, self.ready_wait).await
    }

    fn forget(&self, vm_id: &str) {
        self.channels.forget(vm_id);
        self.clock_unsupported
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(vm_id);
    }

    async fn set_clock(&self, vm: &VmSpec, now: SystemTime) -> Result<ClockOutcome, DriverError> {
        let request = SetClockRequest {
            unix_nanos: unix_nanos(now)?,
        };
        let call = self
            .channels
            .idempotent(self.dialer.as_ref(), vm, |channel| async move {
                desktop_client(channel).set_clock(request).await
            });
        let answer = tokio::time::timeout(SET_CLOCK_DEADLINE, call)
            .await
            .map_err(|_| DriverError::new("vm-daemon: set_clock deadline exceeded"))??;
        match answer {
            Ok(r) => Ok(ClockOutcome::Answered {
                applied: r.into_inner().applied,
            }),
            Err(s) if s.code() == tonic::Code::Unimplemented => Ok(self.clock_unsupported(&vm.id)),
            Err(s) => Err(daemon_error(&s)),
        }
    }

    /// Dials the daemon afresh (no cached channel, as the guest is about to stop running) and
    /// calls `SyncFilesystems`, all within [`SYNC_FILESYSTEMS_DEADLINE`].
    async fn sync_filesystems(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.sync_filesystems(SyncFilesystemsRequest {}).await;
            answer.map_err(|s| daemon_error(&s))
        };
        tokio::time::timeout(SYNC_FILESYSTEMS_DEADLINE, call)
            .await
            .map_err(|_| DriverError::new("vm-daemon: sync_filesystems deadline exceeded"))??;
        Ok(())
    }

    async fn agent_input(
        &self,
        vm: &VmSpec,
        input: &AgentInput,
    ) -> Result<AgentOutput, InputError> {
        let request = AgentInputRequest {
            agent_id: input.agent_id.clone(),
            display: input.display,
            kind: input.kind.clone(),
            args: input.args.clone(),
            execution_token: input.execution_token.clone(),
            tool_ref: input.tool_ref.clone(),
            arguments: input.arguments.clone(),
            destination: input.destination.clone(),
            credential_handle: input.credential_handle.clone(),
        };
        // The key push counts too: a deadline bounds when the input can still land.
        let call = async {
            let keyed = self.channels.keyed(self.dialer.as_ref(), vm, &self.keys);
            let channel = keyed.await.map_err(InputError::Driver)?;
            let sent = desktop_client(channel).agent_input(request).await;
            sent.map_err(|s| input_error(&s))
        };
        let res = deadline::within(deadline::input_deadline(&input.kind), call)
            .await
            .unwrap_or_else(|| {
                let late = DriverError::new("vm-daemon: input deadline exceeded");
                Err(InputError::Driver(late))
            });
        if matches!(res, Err(InputError::Driver(_))) {
            self.channels.evict(&vm.id);
        }
        let r = res?.into_inner();
        Ok(AgentOutput {
            result: r.result,
            content_type: r.content_type,
            installed_debs: r.installed_debs.into_iter().map(deb_of).collect(),
        })
    }

    async fn set_control(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        held_by_user: bool,
    ) -> Result<(), DriverError> {
        let request = SetControlRequest {
            agent_id: agent_id.to_string(),
            held_by_user,
        };
        self.channels
            .idempotent(self.dialer.as_ref(), vm, |channel| {
                let request = request.clone();
                async move { desktop_client(channel).set_control(request).await }
            })
            .await?
            .map_err(|s| daemon_error(&s))?;
        Ok(())
    }

    async fn ensure(
        &self,
        vm: &VmSpec,
        desktop: &DesktopSpec,
    ) -> Result<DesktopHandle, DriverError> {
        let request = EnsureDesktopRequest {
            agent_id: desktop.agent_id.clone(),
            kind: vm.kind.to_proto() as i32,
            shared_enabled: desktop.shared_enabled,
            display: desktop.display,
        };
        let res = self
            .channels
            .idempotent(self.dialer.as_ref(), vm, |channel| {
                let request = request.clone();
                async move { desktop_client(channel).ensure_desktop(request).await }
            })
            .await?
            .map_err(|s| daemon_error(&s))?
            .into_inner();
        Ok(DesktopHandle {
            user: res.user,
            display: res.display,
            vnc_socket: res.vnc_socket,
        })
    }

    async fn stop(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError> {
        self.client(vm)
            .await?
            .stop_desktop(StopDesktopRequest {
                agent_id: agent_id.to_string(),
            })
            .await
            .map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))?;
        Ok(())
    }

    async fn open_stream(&self, vm: &VmSpec, agent_id: &str) -> Result<DesktopStream, DriverError> {
        let channel = self.dialer.connect(vm).await?;
        publish_keys(&self.keys, channel.clone()).await;
        let (to_desktop, to_rx) = mpsc::channel::<ToDesktop>(STREAM_BUFFER);
        let (out_tx, out_rx) = mpsc::channel(STREAM_BUFFER);
        let first = StreamDesktopRequest {
            agent_id: agent_id.to_string(),
            data: Vec::new(),
            control_token: String::new(),
        };
        let outbound = tokio_stream::once(first).chain(ReceiverStream::new(out_rx));
        tokio::spawn(pump_to_daemon(
            self.keys.clone(),
            channel.clone(),
            to_rx,
            out_tx,
        ));
        let mut inbound = desktop_client(channel)
            .stream_desktop(outbound)
            .await
            .map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))?
            .into_inner();
        let (from_tx, from_desktop) = mpsc::channel(STREAM_BUFFER);
        tokio::spawn(async move {
            while let Ok(Some(m)) = inbound.message().await {
                if from_tx.send(m.data).await.is_err() {
                    break;
                }
            }
        });
        Ok(DesktopStream {
            to_desktop,
            from_desktop,
        })
    }
}
