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

pub const MIN_AGENT_UID: u32 = 20_000;
pub const MAX_AGENT_UID: u32 = 59_999;
pub(super) const MAX_DISPLAY: i32 = 9_999;
pub(super) const SYSTEMCTL_NOT_LOADED: i32 = 5;
const XAUTHORITY_FILE: &str = "Xauthority";
pub const DEFAULT_SAFE_SCRATCH_MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct DesktopConfig {
    pub home_root: String,
    pub run_root: String,
    pub session_bin: String,
    pub memory_max: String,
    pub cpu_quota: String,
    pub tasks_max: u32,
    pub program_tasks_max: u32,
    pub program_memory_max: String,
    pub port_floor_path: String,
    pub ephemeral_range_path: String,
    pub transport: Transport,
    pub ready_timeout: Duration,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopRequest {
    pub agent_id: String,
    pub kind: VmKind,
    pub shared_enabled: bool,
    pub display: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopInfo {
    pub user: String,
    pub display: i32,
    pub vnc_socket: String,
}

pub struct DesktopManager {
    pub(super) host: Arc<dyn Host>,
    pub(super) cfg: DesktopConfig,
    lock: Mutex<bool>,
    pub(super) held_by_user: StdMutex<HashSet<String>>,
    pub(super) displays: Displays,
    probe: Arc<dyn SocketProbe>,
    start_counter: AtomicU64,
    start_tokens: StdMutex<HashMap<String, u64>>,
    pub(super) shared_agents: StdMutex<HashSet<String>>,
    pub(super) clean_homes: StdMutex<HashSet<String>>,
    pub(super) exec_counter: AtomicU64,
    pub(super) installer: Installer,
    pub(super) program_starts: Mutex<()>,
    pub(super) registries: super::exec_net::Registries,
    pub(super) verify: super::verify::VerifyRuns,
    pub(super) ui_stacks: StdMutex<HashMap<String, Vec<super::click_guard::Window>>>,
}

impl DesktopManager {
    #[must_use]
    pub fn new(host: Arc<dyn Host>, cfg: DesktopConfig) -> Self {
        Self::with_probe(host, cfg, Arc::new(UnixProbe))
    }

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

    pub(crate) fn installer(&self) -> &Installer {
        &self.installer
    }

    pub(super) fn home(&self, user: &str) -> String {
        format!("{}/{user}", self.cfg.home_root)
    }

    pub(super) fn run_dir(&self, user: &str) -> String {
        format!("{}/{user}", self.cfg.run_root)
    }

    pub(super) fn xauthority(&self, user: &str) -> String {
        format!("{}/{XAUTHORITY_FILE}", self.run_dir(user))
    }

    pub(super) fn socket(&self, user: &str) -> String {
        format!("{}/vnc.sock", self.run_dir(user))
    }

    pub fn vnc_socket(&self, agent_id: &str) -> Result<String, DesktopError> {
        let id = validate_agent(agent_id)?;
        Ok(self.socket(&user_name(&id)))
    }

    pub async fn ensure(&self, req: &DesktopRequest) -> Result<DesktopInfo, DesktopError> {
        let (info, token) = self.bring_up(req).await?;
        self.await_ready(req, &info, token).await?;
        Ok(info)
    }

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

    fn record_shared(&self, id: &str, shared: bool) {
        let mut shared_agents = self.shared_agents.lock().unwrap();
        if shared {
            shared_agents.insert(id.into());
        } else {
            shared_agents.remove(id);
        }
    }

    fn next_token(&self, id: &str) -> u64 {
        let token = self.start_counter.fetch_add(1, Ordering::SeqCst) + 1;
        self.start_tokens.lock().unwrap().insert(id.into(), token);
        token
    }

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

    pub async fn stop(&self, agent_id: &str) -> Result<(), DesktopError> {
        let id = validate_agent(agent_id)?;
        let _guard = self.lock.lock().await;
        self.stop_locked(&id).await
    }

    async fn stop_locked(&self, id: &str) -> Result<(), DesktopError> {
        let user = user_name(id);
        let stop = Cmd::new("systemctl", ["stop", &service_name(id)]);
        let out = self.host.run(&stop).await?;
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
