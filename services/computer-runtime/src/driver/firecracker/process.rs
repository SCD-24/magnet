use std::ffi::OsString;
use std::fs::OpenOptions;
use std::os::unix::fs::FileTypeExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};

use super::api::ApiClient;
use super::config::FirecrackerConfig;
use super::files::{self, io_err, remove_now};
use super::ident::Owner;
use super::layout::VmLayout;
use super::net;
use crate::driver::relay::Relays;
use crate::driver::DriverError;

pub const API_SOCKET_WAIT: Duration = Duration::from_secs(5);
const API_SOCKET_POLL: Duration = Duration::from_millis(10);
const JAILED_API_SOCKET: &str = "/run/api.sock";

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

pub async fn wait_for_api(
    socket: &Path,
    mut child: Option<&mut Child>,
    bound: Duration,
) -> Result<(), DriverError> {
    let deadline = tokio::time::Instant::now() + bound;
    let mut tick = tokio::time::interval(API_SOCKET_POLL);
    loop {
        tick.tick().await;
        let ready = tokio::fs::metadata(socket)
            .await
            .is_ok_and(|m| m.file_type().is_socket());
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

impl Vmm {
    pub(super) async fn await_api(&mut self, layout: &VmLayout) -> Result<(), DriverError> {
        let pid = self
            .pid()
            .ok_or_else(|| DriverError::new("vmm has no pid"))?;
        let pidfile = layout.pidfile();
        std::fs::write(&pidfile, format!("{pid}\n")).map_err(|e| io_err(&pidfile, &e))?;
        let child = match &mut self.process {
            Process::Child(c) => Some(c),
            Process::Adopted(_) => None,
        };
        wait_for_api(&layout.api_socket(), child, API_SOCKET_WAIT).await
    }
}

#[derive(Debug)]
enum Process {
    Child(Child),
    Adopted(Owner),
}

#[derive(Debug)]
pub struct Vmm {
    process: Process,
    api: ApiClient,
    relays: Relays,
    pub(super) boot_args: String,
}

impl Vmm {
    pub(super) fn spawn(
        argv: &[OsString],
        log: &Path,
        api: ApiClient,
        relays: Relays,
    ) -> Result<Self, DriverError> {
        let child = spawn(argv, log)?;
        Ok(Self::from_child(child, api).with_relays(relays))
    }

    #[must_use]
    pub(super) fn from_child(child: Child, api: ApiClient) -> Self {
        Self {
            process: Process::Child(child),
            api,
            relays: Relays::default(),
            boot_args: String::new(),
        }
    }

    #[must_use]
    pub fn adopted(owner: Owner, api: ApiClient) -> Self {
        Self {
            process: Process::Adopted(owner),
            api,
            relays: Relays::default(),
            boot_args: String::new(),
        }
    }

    #[must_use]
    pub fn with_relays(mut self, relays: Relays) -> Self {
        self.relays = relays;
        self
    }

    #[must_use]
    pub fn with_boot_args(mut self, boot_args: String) -> Self {
        self.boot_args = boot_args;
        self
    }

    #[must_use]
    pub fn relays(&self) -> &Relays {
        &self.relays
    }

    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        match &self.process {
            Process::Child(c) => c.id(),
            Process::Adopted(owner) => Some(owner.pid()),
        }
    }

    pub fn is_alive(&mut self) -> bool {
        match &mut self.process {
            Process::Child(c) => matches!(c.try_wait(), Ok(None)),
            Process::Adopted(owner) => !owner.gone(),
        }
    }

    #[must_use]
    pub fn api(&self) -> &ApiClient {
        &self.api
    }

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

pub(super) fn alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: kill(2) with signal 0 only checks for existence.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[cfg(test)]
#[path = "process_tests.rs"]
pub(crate) mod tests;
