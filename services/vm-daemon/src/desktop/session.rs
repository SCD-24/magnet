//! Desktop lifecycle: configuration, the manager, and `ensure` / `stop` of an agent's desktop.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::sync::Mutex;

use super::input::{service_name, user_name, validate_agent};
use super::limits::{BASE_TASKS_MAX, PROGRAM_TASKS_MAX};
use super::programs::{DEFAULT_PROGRAM_MEMORY_MAX, EPHEMERAL_RANGE_SYSCTL, PORT_FLOOR_SYSCTL};
use crate::desktop_ready::{self, SocketProbe, UnixProbe};
use crate::displays::{self, Displays};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError};
use crate::install::Installer;
use crate::shared::{self, run_ok, VmKind};
use crate::shared_disk;
use crate::transport::Transport;

/// Lowest uid given to an agent user.
pub const MIN_AGENT_UID: u32 = 20_000;
/// Highest uid given to an agent user.
pub const MAX_AGENT_UID: u32 = 59_999;
/// Highest X display number accepted.
pub(super) const MAX_DISPLAY: i32 = 9_999;
/// Exit status of `systemctl stop` for a unit that is not loaded.
pub(super) const SYSTEMCTL_NOT_LOADED: i32 = 5;
/// Name of the agent's Xauthority file in its run directory. `desktop-session` writes a fresh
/// MIT-MAGIC-COOKIE-1 there and starts Xvfb with `-auth` on it, so only clients that can read
/// the agent's `0700` run directory (its own uid, and root) may connect to its display.
const XAUTHORITY_FILE: &str = "Xauthority";
/// Default of [`DesktopConfig::safe_scratch_max_bytes`]: 10 GiB.
pub const DEFAULT_SAFE_SCRATCH_MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024;

/// Paths and limits of the desktops; the defaults match the VM image.
#[derive(Debug, Clone)]
pub struct DesktopConfig {
    /// Parent of the agent homes.
    pub home_root: String,
    /// Parent of the per-agent run directories holding the VNC sockets.
    pub run_root: String,
    /// The image's session launcher (`desktop-session <display> <socket>`).
    pub session_bin: String,
    /// `MemoryMax` of an agent slice.
    pub memory_max: String,
    /// `CPUQuota` of an agent slice.
    pub cpu_quota: String,
    /// `TasksMax` of each desktop and `exec` unit of an agent, per unit.
    pub tasks_max: u32,
    /// `TasksMax` of each program unit without the desktop, per unit.
    pub program_tasks_max: u32,
    /// `MemoryMax` of all of an agent's programs together (its programs slice).
    pub program_memory_max: String,
    /// The sysctl file holding the lowest port an agent may bind; see `raise_port_floor`.
    pub port_floor_path: String,
    /// The sysctl file holding the ephemeral port range; see `raise_port_floor`.
    pub ephemeral_range_path: String,
    /// How the daemon reaches the platform; only `Vsock` gives desktops loopback IP.
    pub transport: Transport,
    /// How long `ensure` waits for the VNC socket to accept a connection. The default is
    /// `VM_DAEMON_DESKTOP_READY_SECS` seconds (at least 1; 20 when unset or invalid).
    pub ready_timeout: Duration,
    /// Soft size bound of one agent's safe-run scratch, in bytes.
    pub safe_scratch_max_bytes: u64,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            home_root: "/home".into(),
            run_root: "/run/magnet".into(),
            session_bin: "/usr/local/libexec/magnet/desktop-session".into(),
            memory_max: "2G".into(),
            cpu_quota: "200%".into(),
            tasks_max: BASE_TASKS_MAX,
            program_tasks_max: PROGRAM_TASKS_MAX,
            program_memory_max: DEFAULT_PROGRAM_MEMORY_MAX.into(),
            port_floor_path: PORT_FLOOR_SYSCTL.into(),
            ephemeral_range_path: EPHEMERAL_RANGE_SYSCTL.into(),
            transport: Transport::Tcp,
            ready_timeout: desktop_ready::ready_timeout(
                std::env::var(desktop_ready::READY_SECS_ENV).ok().as_deref(),
            ),
            safe_scratch_max_bytes: DEFAULT_SAFE_SCRATCH_MAX_BYTES,
        }
    }
}

/// What to bring up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopRequest {
    /// The agent (ULID).
    pub agent_id: String,
    /// Kind of the VM the daemon runs in.
    pub kind: VmKind,
    /// Whether the user opted agents into `/shared`.
    pub shared_enabled: bool,
    /// X display number allocated by the Computer Runtime.
    pub display: i32,
}

/// A running desktop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopInfo {
    /// Linux user the desktop runs as.
    pub user: String,
    /// X display number.
    pub display: i32,
    /// Absolute path of the `0600` VNC unix socket.
    pub vnc_socket: String,
}

/// Brings per-agent desktops up and down.
pub struct DesktopManager {
    pub(super) host: Arc<dyn Host>,
    pub(super) cfg: DesktopConfig,
    // Serialises mutations: useradd, group edits and unit starts must not interleave. Holds
    // whether `displays` was rebuilt from the running units (they outlive a daemon restart).
    lock: Mutex<bool>,
    /// Agents (lowercase ids) whose input lock the user holds; their `AgentInput` is refused.
    pub(super) held_by_user: StdMutex<HashSet<String>>,
    /// Display of each agent's running desktop; `AgentInput` must name it.
    pub(super) displays: Displays,
    /// How `ensure` finds out that the VNC socket accepts connections.
    probe: Arc<dyn SocketProbe>,
    /// Source of start tokens: each unit start takes the next one.
    start_counter: AtomicU64,
    /// Token of the start behind each agent's current unit (lowercase id); dropped on stop. A cap
    /// stops the unit only while the token it holds is still the recorded one.
    start_tokens: StdMutex<HashMap<String, u64>>,
    /// Agents (lowercase ids) whose last `ensure` gave them `/shared`; their `exec` may write it.
    pub(super) shared_agents: StdMutex<HashSet<String>>,
    /// Users whose home is known to hold no file of another owner, for this daemon's life.
    pub(super) clean_homes: StdMutex<HashSet<String>>,
    /// Source of the per-run `exec` unit names.
    pub(super) exec_counter: AtomicU64,
    /// Runs `install` inputs as root, one at a time.
    pub(super) installer: Installer,
    /// Serialises `start_program`, so two starts cannot both pass the name and cap checks. Never
    /// taken by `stop_program`, list or logs; `stop_all_programs` takes it, so it cannot run
    /// mid-start.
    pub(super) program_starts: Mutex<()>,
    /// State of the per-agent registry namespaces.
    pub(super) registries: super::exec_net::Registries,
    /// State of the verify runs.
    pub(super) verify: super::verify::VerifyRuns,
    /// The window stack of each agent's last `ui_tree` (lowercase id), which a later `click` is
    /// checked against ([`super::click_guard`]); dropped on stop.
    pub(super) ui_stacks: StdMutex<HashMap<String, Vec<super::click_guard::Window>>>,
}

impl DesktopManager {
    /// A manager acting through `host`.
    #[must_use]
    pub fn new(host: Arc<dyn Host>, cfg: DesktopConfig) -> Self {
        Self::with_probe(host, cfg, Arc::new(UnixProbe))
    }

    /// Like [`Self::new`], with `probe` deciding whether the VNC socket accepts connections.
    #[must_use]
    pub fn with_probe(
        host: Arc<dyn Host>,
        cfg: DesktopConfig,
        probe: Arc<dyn SocketProbe>,
    ) -> Self {
        let installer = Installer::new(host.clone());
        Self {
            host,
            cfg,
            lock: Mutex::new(false),
            held_by_user: StdMutex::new(HashSet::new()),
            displays: Displays::default(),
            probe,
            start_counter: AtomicU64::new(0),
            start_tokens: StdMutex::new(HashMap::new()),
            shared_agents: StdMutex::new(HashSet::new()),
            clean_homes: StdMutex::new(HashSet::new()),
            exec_counter: AtomicU64::new(0),
            installer,
            program_starts: Mutex::new(()),
            registries: super::exec_net::Registries::default(),
            verify: super::verify::VerifyRuns::default(),
            ui_stacks: StdMutex::new(HashMap::new()),
        }
    }

    /// The installer behind `install` inputs; package reinstalls share its single-install guard.
    pub(crate) fn installer(&self) -> &Installer {
        &self.installer
    }

    pub(super) fn home(&self, user: &str) -> String {
        format!("{}/{user}", self.cfg.home_root)
    }

    pub(super) fn run_dir(&self, user: &str) -> String {
        format!("{}/{user}", self.cfg.run_root)
    }

    /// The agent's Xauthority file (see [`XAUTHORITY_FILE`]).
    pub(super) fn xauthority(&self, user: &str) -> String {
        format!("{}/{XAUTHORITY_FILE}", self.run_dir(user))
    }

    pub(super) fn socket(&self, user: &str) -> String {
        format!("{}/vnc.sock", self.run_dir(user))
    }

    /// Path of the agent's VNC unix socket (it exists only while the desktop runs).
    pub fn vnc_socket(&self, agent_id: &str) -> Result<String, DesktopError> {
        let id = validate_agent(agent_id)?;
        Ok(self.socket(&user_name(&id)))
    }

    /// Makes the agent's desktop exist and run. Idempotent: a running desktop is left alone and
    /// keeps the display it started on (read from its unit when the daemon restarted under it).
    /// A display another agent's desktop runs on is refused ([`DesktopError::DisplayMismatch`]);
    /// the first call after a daemon start reads every running desktop's display from systemd,
    /// and fails (nothing started) when it cannot. Returns once the VNC socket accepts a
    /// connection; when it does not within `ready_timeout`, the socket is tried once more under
    /// the lock, and if it still does not answer a desktop this call started (and no later call
    /// replaced) is stopped and the call fails.
    pub async fn ensure(&self, req: &DesktopRequest) -> Result<DesktopInfo, DesktopError> {
        let (info, token) = self.bring_up(req).await?;
        self.await_ready(req, &info, token).await?;
        Ok(info)
    }

    /// Everything of `ensure` that mutates the host, under the lock. The lock is released before
    /// the socket wait so that a slow desktop does not hold up other agents' ensures; a second
    /// `ensure` of the same agent then finds the unit active and does not start it again.
    /// The token is `Some` when this call started the unit: it identifies that start.
    pub(super) async fn bring_up(
        &self,
        req: &DesktopRequest,
    ) -> Result<(DesktopInfo, Option<u64>), DesktopError> {
        let id = validate_agent(&req.agent_id)?;
        if !(1..=MAX_DISPLAY).contains(&req.display) {
            return Err(DesktopError::InvalidArgument(format!(
                "display must be 1..={MAX_DISPLAY}"
            )));
        }
        let user = user_name(&id);
        let host = self.host.as_ref();
        let shared = shared::allowed(req.kind, req.shared_enabled);
        let mut rebuilt = self.lock.lock().await;
        if !*rebuilt {
            for (agent, display) in displays::running(host, &self.cfg.session_bin).await? {
                self.displays.record(&agent, display);
            }
            *rebuilt = true;
        }
        if self.displays.taken_by_other(req.display, &id) {
            tracing::warn!(user = %user, "display_mismatch: the display is another agent's");
            return Err(DesktopError::DisplayMismatch);
        }

        let disk = shared_disk::mode();
        shared::provision_for(host, shared, disk, shared_disk::read_mountinfo).await?;
        self.ensure_user(&user).await?;
        self.repair_home(&user).await?;
        self.ensure_dirs(&user).await?;
        shared::set_membership(host, &user, shared).await?;
        self.record_shared(&id, shared);
        run_ok(host, &self.agent_slice_limits(&id)).await?;
        let started = self.start(&id, &user, req.display, shared).await?;
        let token = started.then(|| self.next_token(&id));
        let display = if started {
            req.display
        } else {
            self.running_display(&id).await?
        };
        self.displays.record(&id, display);

        let info = DesktopInfo {
            vnc_socket: self.socket(&user),
            user,
            display,
        };
        Ok((info, token))
    }

    /// Records whether the agent's `exec` units may write `/shared`.
    fn record_shared(&self, id: &str, shared: bool) {
        let mut shared_agents = self.shared_agents.lock().unwrap();
        if shared {
            shared_agents.insert(id.into());
        } else {
            shared_agents.remove(id);
        }
    }

    /// Records a new start of the agent's unit and returns its token. Called under the lock.
    fn next_token(&self, id: &str) -> u64 {
        let token = self.start_counter.fetch_add(1, Ordering::SeqCst) + 1;
        self.start_tokens.lock().unwrap().insert(id.into(), token);
        token
    }

    /// Waits for the desktop's VNC socket; at the cap, see [`Self::cap_reached`].
    async fn await_ready(
        &self,
        req: &DesktopRequest,
        info: &DesktopInfo,
        token: Option<u64>,
    ) -> Result<(), DesktopError> {
        let cap = self.cfg.ready_timeout;
        let waited = desktop_ready::wait_ready(self.probe.as_ref(), &info.vnc_socket, cap).await;
        let agent = &req.agent_id;
        if let Some(waited) = waited {
            let elapsed_ms = u64::try_from(waited.as_millis()).unwrap_or(u64::MAX);
            tracing::info!(agent = %agent, elapsed_ms, "desktop ready");
            return Ok(());
        }
        tracing::warn!(agent = %agent, cap_secs = cap.as_secs(), started = token.is_some(), "desktop_not_ready");
        if self.cap_reached(agent, info, token).await {
            return Ok(());
        }
        Err(DesktopError::Host(HostError(format!(
            "desktop_not_ready: no VNC socket within {}s",
            cap.as_secs()
        ))))
    }

    /// The cap fired. Under the lock, so no other ensure or stop interleaves, tries the socket
    /// once more and returns whether it answered (nothing is stopped then). Otherwise stops the
    /// unit only if `token` is still the start recorded for the agent: a unit another call
    /// started, or none (stopped meanwhile), is left alone.
    async fn cap_reached(&self, agent: &str, info: &DesktopInfo, token: Option<u64>) -> bool {
        let _guard = self.lock.lock().await;
        if self.probe.accepts(&info.vnc_socket).await {
            return true;
        }
        let id = agent.to_ascii_lowercase();
        let current = self.start_tokens.lock().unwrap().get(&id).copied();
        if token.is_some() && token == current {
            if let Err(e) = self.stop_locked(&id).await {
                tracing::error!(agent = %agent, error = %e, "cannot stop the desktop that never became ready");
            }
        }
        false
    }

    /// The display of the agent's already running desktop: the recorded one, else (the daemon
    /// restarted under it) the one in its unit's command line.
    async fn running_display(&self, id: &str) -> Result<i32, DesktopError> {
        if let Some(display) = self.displays.of(id) {
            return Ok(display);
        }
        let unit = service_name(id);
        let show = ["show", "--property=ExecStart", "--value", &unit];
        let out = self.host.run(&Cmd::new("systemctl", show)).await?;
        match displays::from_exec_start(&out.stdout, &self.cfg.session_bin) {
            Some(display) if out.ok() && self.displays.owner(display).is_none() => Ok(display),
            _ => Err(DesktopError::Policy(
                "cannot tell the display of the running desktop".into(),
            )),
        }
    }

    /// Stops the agent's desktop and removes its VNC socket; the user and home stay.
    /// Idempotent: a desktop that is not running is already stopped. The desktop keeps its
    /// display binding unless the stop succeeded.
    pub async fn stop(&self, agent_id: &str) -> Result<(), DesktopError> {
        let id = validate_agent(agent_id)?;
        let _guard = self.lock.lock().await;
        self.stop_locked(&id).await
    }

    /// [`Self::stop`] for a validated lowercase id, with the manager lock held by the caller.
    async fn stop_locked(&self, id: &str) -> Result<(), DesktopError> {
        let user = user_name(id);
        let stop = Cmd::new("systemctl", ["stop", &service_name(id)]);
        let out = self.host.run(&stop).await?;
        // Not loaded is the goal state too.
        if !out.ok() && out.status != SYSTEMCTL_NOT_LOADED {
            return Err(DesktopError::CommandFailed {
                cmd: stop.line(),
                status: out.status,
            });
        }
        self.displays.forget(id);
        self.ui_stacks.lock().unwrap().remove(id);
        self.start_tokens.lock().unwrap().remove(id);
        run_ok(
            self.host.as_ref(),
            &Cmd::new("rm", ["--force", &self.socket(&user)]),
        )
        .await
    }
}
