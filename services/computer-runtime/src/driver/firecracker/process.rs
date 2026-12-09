//! Spawning Firecracker (directly or through the jailer) and the `OpGuard` that kills it when
//! an operation is abandoned.
//!
//! The jailer runs without `--daemonize` and `--new-pid-ns`, so it execs into Firecracker and
//! the spawned child's pid is the Firecracker pid.

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};

use super::api::ApiClient;
use super::config::FirecrackerConfig;
use super::files::{self, io_err, remove_now};
use super::ident::Owner;
use super::layout::VmLayout;
use super::net;
use super::transport;
use crate::driver::relay::Relays;
use crate::driver::DriverError;

/// How long a fresh VMM may take to open its API socket.
pub const API_SOCKET_WAIT: Duration = Duration::from_secs(5);
/// How often the API socket is looked for.
const API_SOCKET_POLL: Duration = Duration::from_millis(10);
/// API socket path inside the jail.
const JAILED_API_SOCKET: &str = "/run/api.sock";

/// The argv that starts the VM's Firecracker: the jailer (chroot under `state_dir`, the
/// configured uid/gid, the VM's own empty network namespace when `network` is on) or
/// Firecracker itself.
pub fn firecracker_argv(
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
) -> Result<Vec<OsString>, DriverError> {
    let Some(jailer) = &cfg.jailer else {
        return Ok(vec![
            cfg.firecracker_bin.clone().into(),
            "--api-sock".into(),
            layout.api_socket().into(),
        ]);
    };
    let mut argv: Vec<OsString> = vec![
        jailer.bin.clone().into(),
        "--id".into(),
        layout.vm_id().into(),
        "--exec-file".into(),
        cfg.firecracker_bin.clone().into(),
        "--uid".into(),
        jailer.uid.to_string().into(),
        "--gid".into(),
        jailer.gid.to_string().into(),
        "--chroot-base-dir".into(),
        cfg.state_dir.clone().into(),
    ];
    if cfg.network {
        argv.push("--netns".into());
        argv.push(net::netns_path(layout.vm_id())?.into());
    }
    argv.extend(["--".into(), "--api-sock".into(), JAILED_API_SOCKET.into()]);
    Ok(argv)
}

/// Clears what a previous run left behind (the jailer recreates `dev/` and its copy of the
/// binary; sockets and the pidfile belong to a dead VMM) and creates `run/`, owned by the
/// jailer uid/gid when jailed.
pub fn prepare(cfg: &FirecrackerConfig, layout: &VmLayout) -> Result<(), DriverError> {
    let mut leftovers = layout.sockets();
    leftovers.push(layout.pidfile());
    if cfg.jailer.is_some() {
        leftovers.push(layout.root().join("dev"));
        leftovers.push(layout.root().join(cfg.exec_name()));
        leftovers.push(layout.root().join(format!("{}.pid", cfg.exec_name())));
    }
    for path in &leftovers {
        remove_now(path)?;
    }
    let run = layout.run_dir();
    files::mkdir(&run)?;
    files::own(cfg, &run)
}

/// Spawns `argv` with stdout and stderr appended to `log`. The child is killed if dropped.
pub(super) fn spawn(argv: &[OsString], log: &Path) -> Result<Child, DriverError> {
    let (program, rest) = argv
        .split_first()
        .ok_or_else(|| DriverError::new("empty command"))?;
    let open = || OpenOptions::new().create(true).append(true).open(log);
    let stdout = open().map_err(|e| io_err(log, &e))?;
    let stderr = open().map_err(|e| io_err(log, &e))?;
    Command::new(program)
        .args(rest)
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(stderr)
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| DriverError::new(format!("spawn {}: {e}", program.to_string_lossy())))
}

/// Polls for the API socket every 10 ms, up to `bound`. Fails early if `child` exits.
pub async fn wait_for_api(
    socket: &Path,
    mut child: Option<&mut Child>,
    bound: Duration,
) -> Result<(), DriverError> {
    let deadline = tokio::time::Instant::now() + bound;
    let mut tick = tokio::time::interval(API_SOCKET_POLL);
    loop {
        tick.tick().await;
        let ready = std::fs::metadata(socket).is_ok_and(|m| m.file_type().is_socket());
        if ready {
            return Ok(());
        }
        if let Some(Ok(Some(status))) = child.as_deref_mut().map(Child::try_wait) {
            return Err(DriverError::new(format!(
                "vmm exited before its api socket: {status}"
            )));
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(DriverError::new(format!(
                "api socket {} missing after {bound:?}",
                socket.display()
            )));
        }
    }
}

/// Prepares, binds the relays, spawns ([`Vmm::spawn`] takes them, so nothing spawns first) and
/// waits for the VM's Firecracker. The VMM, with its relays, is handed to `guard` as soon as it
/// exists, so abandoning this call kills it and stops them.
pub async fn launch(
    guard: &mut OpGuard,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    api_timeout: Duration,
) -> Result<(), DriverError> {
    prepare(cfg, layout)?;
    let relays = transport::bind(cfg, layout)?;
    let api = ApiClient::new(layout.api_socket(), api_timeout);
    let argv = firecracker_argv(cfg, layout)?;
    let vmm = guard.set_vmm(Vmm::spawn(&argv, &layout.log(), api, relays)?);
    let pid = vmm
        .pid()
        .ok_or_else(|| DriverError::new("vmm has no pid"))?;
    let pidfile = layout.pidfile();
    std::fs::write(&pidfile, format!("{pid}\n")).map_err(|e| io_err(&pidfile, &e))?;
    let child = match &mut vmm.process {
        Process::Child(c) => Some(c),
        Process::Adopted(_) => None,
    };
    wait_for_api(&layout.api_socket(), child, API_SOCKET_WAIT).await
}

#[derive(Debug)]
enum Process {
    /// Spawned by this process.
    Child(Child),
    /// Found running at startup (pidfile); not our child. Signalled only while it still
    /// [`Owner::holds`].
    Adopted(Owner),
}

/// A running Firecracker process, its API client and its guest-to-host relays, which stop
/// when it is dropped (after [`Vmm::terminate`], or with the guard or registry entry holding
/// it).
#[derive(Debug)]
pub struct Vmm {
    process: Process,
    api: ApiClient,
    relays: Relays,
}

impl Vmm {
    /// Spawns `argv` ([`spawn`]) as a VMM owning `relays`. Taking them by value puts binding
    /// first: a VMM never spawns before its relays listen.
    pub(super) fn spawn(
        argv: &[OsString],
        log: &Path,
        api: ApiClient,
        relays: Relays,
    ) -> Result<Self, DriverError> {
        let child = spawn(argv, log)?;
        Ok(Self::from_child(child, api).with_relays(relays))
    }

    /// A VMM this process spawned, without relays; the driver spawns through [`Vmm::spawn`].
    #[must_use]
    pub(super) fn from_child(child: Child, api: ApiClient) -> Self {
        Self {
            process: Process::Child(child),
            api,
            relays: Relays::default(),
        }
    }

    /// A VMM found running (from its pidfile) that this process did not spawn, identified by
    /// `owner`, without relays.
    #[must_use]
    pub fn adopted(owner: Owner, api: ApiClient) -> Self {
        Self {
            process: Process::Adopted(owner),
            api,
            relays: Relays::default(),
        }
    }

    /// The VMM owning `relays` from now on; any it held before stop. Adoption binds them late.
    #[must_use]
    pub fn with_relays(mut self, relays: Relays) -> Self {
        self.relays = relays;
        self
    }

    /// The guest-to-host relays the VMM owns.
    #[must_use]
    pub fn relays(&self) -> &Relays {
        &self.relays
    }

    /// The VMM's pid, while known.
    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        match &self.process {
            Process::Child(c) => c.id(),
            Process::Adopted(owner) => Some(owner.pid()),
        }
    }

    /// The VMM's API client.
    #[must_use]
    pub fn api(&self) -> &ApiClient {
        &self.api
    }

    /// Sends SIGKILL without waiting. An adopted pid that no longer names the process adopted,
    /// or that `/proc` cannot identify, is not signalled; the log says which.
    pub fn kill(&mut self) {
        match &mut self.process {
            Process::Child(c) => {
                if let Err(e) = c.start_kill() {
                    tracing::debug!(error = %e, "vmm already gone");
                }
            }
            Process::Adopted(owner) if owner.holds() => sigkill(owner.pid()),
            Process::Adopted(owner) => {
                let why = if owner.gone() {
                    "is gone"
                } else {
                    "cannot be identified"
                };
                let pid = owner.pid();
                tracing::warn!(pid, "adopted vmm {why}; its pid is not signalled");
            }
        }
    }

    /// Kills the VMM and waits, up to `bound`, until it is gone. An adopted VMM that `/proc`
    /// cannot identify is neither signalled nor taken for gone: the wait times out.
    pub async fn terminate(mut self, bound: Duration) -> Result<(), DriverError> {
        self.kill();
        let gone = async {
            match &mut self.process {
                Process::Child(c) => drop(c.wait().await),
                Process::Adopted(owner) => {
                    let mut tick = tokio::time::interval(API_SOCKET_POLL);
                    while !owner.gone() {
                        tick.tick().await;
                    }
                }
            }
        };
        tokio::time::timeout(bound, gone).await.map_err(|_| {
            DriverError::new(format!("vmm {:?} still alive after {bound:?}", self.pid()))
        })
    }
}

fn sigkill(pid: u32) {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return;
    };
    // SAFETY: kill(2) takes plain integers and touches no memory of this process.
    if unsafe { libc::kill(pid, libc::SIGKILL) } != 0 {
        tracing::debug!(pid, error = %std::io::Error::last_os_error(), "vmm already gone");
    }
}

/// Whether a process with this pid exists (zombies count).
pub(super) fn alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: kill(2) with signal 0 only checks for existence.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// Undoes a driver operation that did not finish. Unless [`OpGuard::disarm`]ed, dropping it
/// SIGKILLs the VMM it holds (without waiting), stops that VMM's relays (dropping it) and
/// removes the temp files it tracks (synchronously, best effort, logged). Once it has held a
/// VMM, the VM's sockets (relay sockets included), pidfile and network are kept: that VMM may
/// still be exiting, and the next operation's `reconcile` kills and waits for it before
/// releasing them. Without one, it removes them too.
#[derive(Debug)]
pub struct OpGuard {
    layout: VmLayout,
    network: bool,
    vmm: Option<Vmm>,
    held: bool,
    temp: Vec<PathBuf>,
    armed: bool,
}

impl OpGuard {
    /// An armed guard for one operation on `layout`'s VM; `network` tears its namespace down.
    /// Dropped while armed, it drops the VMM it holds, stopping its relays.
    #[must_use]
    pub fn new(layout: VmLayout, network: bool) -> Self {
        Self {
            layout,
            network,
            vmm: None,
            held: false,
            temp: Vec::new(),
            armed: true,
        }
    }

    /// Takes ownership of `vmm`, killing any VMM held before.
    pub fn set_vmm(&mut self, vmm: Vmm) -> &mut Vmm {
        if let Some(mut old) = self.vmm.take() {
            old.kill();
        }
        self.held = true;
        self.vmm.insert(vmm)
    }

    /// The VMM held, if any.
    pub fn vmm_mut(&mut self) -> Option<&mut Vmm> {
        self.vmm.as_mut()
    }

    /// Hands the VMM back; the guard no longer kills it, and still keeps its resources if
    /// dropped.
    pub fn take_vmm(&mut self) -> Option<Vmm> {
        self.vmm.take()
    }

    /// Deletes `path` (file or directory) if the operation is abandoned.
    pub fn track_temp(&mut self, path: PathBuf) {
        self.temp.push(path);
    }

    /// The operation finished: nothing is undone. Take the VMM out first with
    /// [`OpGuard::take_vmm`] to keep it; one still held is dropped (a spawned one is killed).
    pub fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for OpGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let vm_id = self.layout.vm_id();
        tracing::warn!(vm_id, "driver operation abandoned; cleaning up");
        if let Some(vmm) = self.vmm.as_mut() {
            vmm.kill();
        }
        let owned = if self.held {
            tracing::warn!(
                vm_id,
                "vmm may still be exiting; reconcile releases its resources"
            );
            Vec::new()
        } else {
            let mut owned = self.layout.sockets();
            owned.push(self.layout.pidfile());
            owned
        };
        for path in owned.iter().chain(&self.temp) {
            if let Err(e) = remove_now(path) {
                tracing::warn!(vm_id, path = %path.display(), error = %e, "cleanup failed");
            }
        }
        if self.network && !self.held {
            net::down_blocking(vm_id);
        }
    }
}

#[cfg(test)]
#[path = "process_tests.rs"]
pub(crate) mod tests;
