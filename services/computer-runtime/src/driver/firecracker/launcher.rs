use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;

use super::api::ApiClient;
use super::config::FirecrackerConfig;
use super::ident::Owner;
use super::layout::VmLayout;
use super::process::{self, Vmm};
use super::transport::FirecrackerTransport;
use super::{archive, files, net, shared_disk, size};
use crate::driver::config::RelayTargets;
use crate::driver::launcher::{self, Machine, Probe, VmHandle, VmLauncher};
use crate::driver::relay::{self, RelayRoute, Relays};
use crate::driver::{DriverError, VmmState};

const GUEST_CID: u32 = 3;

pub const API_TIMEOUT: Duration = Duration::from_secs(120);

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

const TERMINATE_WAIT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub struct FirecrackerLauncher {
    cfg: FirecrackerConfig,
    proc: PathBuf,
    transport: FirecrackerTransport,
    api_timeout: Duration,
}

impl FirecrackerLauncher {
    #[must_use]
    pub fn new(cfg: FirecrackerConfig, proc: PathBuf) -> Self {
        Self {
            transport: FirecrackerTransport::new(cfg.clone()),
            cfg,
            proc,
            api_timeout: API_TIMEOUT,
        }
    }

    #[cfg(test)]
    #[must_use]
    pub(crate) fn with_api_timeout(mut self, timeout: Duration) -> Self {
        self.api_timeout = timeout;
        self
    }
}

#[async_trait]
impl Probe for ApiClient {
    async fn responds(&self) -> bool {
        self.get("/").await.is_ok()
    }
}

#[async_trait]
impl VmHandle for Vmm {
    fn pid(&self) -> Option<u32> {
        Vmm::pid(self)
    }

    fn is_alive(&mut self) -> bool {
        Vmm::is_alive(self)
    }

    fn relays(&self) -> &Relays {
        Vmm::relays(self)
    }

    fn kill(&mut self) {
        Vmm::kill(self);
    }

    async fn terminate(self: Box<Self>, bound: Duration) -> Result<(), DriverError> {
        Vmm::terminate(*self, bound).await
    }

    async fn ready(&mut self, layout: &VmLayout) -> Result<(), DriverError> {
        self.await_api(layout).await
    }

    fn probe(&self) -> Box<dyn Probe> {
        Box::new(self.api().clone())
    }

    async fn boot(&self, layout: &VmLayout, machine: Machine) -> Result<(), DriverError> {
        let api = self.api();
        api.machine_config(machine.vcpus, machine.mem_mib).await?;
        api.boot_source(&layout.api_path(&layout.kernel())?, &self.boot_args)
            .await?;
        api.drive("rootfs", &layout.api_path(&layout.rootfs())?, true, false)
            .await?;
        api.drive(
            "workspace",
            &layout.api_path(&layout.workspace())?,
            false,
            false,
        )
        .await?;
        api.drive(
            "config",
            &layout.api_path(&layout.config_drive())?,
            false,
            true,
        )
        .await?;
        let shared = layout.api_path(&layout.shared_disk())?;
        api.drive(shared_disk::DRIVE_ID, &shared, false, false)
            .await?;
        api.vsock(GUEST_CID, &layout.api_path(&layout.vsock_socket())?)
            .await?;
        api.instance_start().await
    }

    async fn load_snapshot(&self, layout: &VmLayout) -> Result<(), DriverError> {
        let vmstate = layout.api_path(&layout.snapshot_vmstate())?;
        let mem = layout.api_path(&layout.snapshot_mem())?;
        self.api().snapshot_load(&vmstate, &mem, false).await
    }

    async fn set_paused(&self, paused: bool) -> Result<(), DriverError> {
        self.api().set_paused(paused).await
    }

    async fn snapshot(
        &self,
        layout: &VmLayout,
        vmstate: &Path,
        mem: &Path,
    ) -> Result<(), DriverError> {
        self.api()
            .snapshot_create(&layout.api_path(vmstate)?, &layout.api_path(mem)?)
            .await
    }
}

#[async_trait]
impl VmLauncher for FirecrackerLauncher {
    fn check_host_memory(&self, mem_mib: u32) -> Result<(), DriverError> {
        size::check_this_host(mem_mib)
    }

    fn own(&self, path: &Path) -> Result<(), DriverError> {
        files::own(&self.cfg, path)
    }

    async fn prepare(&self, layout: &VmLayout) -> Result<(), DriverError> {
        if self.cfg.network {
            net::up(layout.vm_id()).await?;
        }
        process::prepare(&self.cfg, layout)
    }

    fn relay_targets(&self) -> &RelayTargets {
        &self.cfg.relays
    }

    fn start_relays(
        &self,
        vm_id: &str,
        owner: Option<&str>,
        routes: Vec<RelayRoute>,
    ) -> Result<Relays, DriverError> {
        relay::bind(&self.transport, vm_id, owner, routes)
    }

    async fn spawn(
        &self,
        layout: &VmLayout,
        relays: Relays,
    ) -> Result<Box<dyn VmHandle>, DriverError> {
        let api = ApiClient::new(layout.api_socket(), self.api_timeout);
        let argv = process::firecracker_argv(&self.cfg, layout)?;
        let vmm = Vmm::spawn(&argv, &layout.log(), api, relays)?;
        Ok(Box::new(vmm.with_boot_args(self.cfg.boot_args.clone())))
    }

    async fn release(&self, layout: &VmLayout) -> Result<(), DriverError> {
        if self.cfg.network {
            net::down(layout.vm_id()).await?;
        }
        for path in &self.leftovers(layout) {
            files::remove(path).await?;
        }
        Ok(())
    }

    fn leftovers(&self, layout: &VmLayout) -> Vec<PathBuf> {
        let mut owned = layout.sockets();
        owned.push(layout.pidfile());
        owned
    }

    fn abandon(&self, layout: &VmLayout) {
        if self.cfg.network {
            net::down_blocking(layout.vm_id());
        }
    }

    fn in_flight(&self, layout: &VmLayout) -> bool {
        read_pid(layout).is_some_and(process::alive) && layout.api_socket().exists()
    }

    fn known_vms(&self) -> Result<Vec<String>, DriverError> {
        let base = self.cfg.state_dir.join(self.cfg.exec_name());
        let entries = match std::fs::read_dir(&base) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(files::io_err(&base, &e)),
        };
        Ok(entries
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect())
    }

    async fn reconcile(
        &self,
        layout: &VmLayout,
    ) -> Result<Option<(Box<dyn VmHandle>, VmmState)>, DriverError> {
        let vm_id = layout.vm_id();
        let Some(pid) = read_pid(layout) else {
            return Ok(None);
        };
        match Owner::of(&self.proc, pid, layout) {
            Ok(Some(owner)) => {
                if let Some(adopted) = self.adopt_or_kill(layout, owner).await? {
                    return Ok(Some(adopted));
                }
            }
            Ok(None) => tracing::warn!(
                vm_id,
                pid,
                "pidfile names a process that is not this vm's vmm; not adopted, not signalled"
            ),
            Err(e) => {
                return Err(DriverError::new(format!(
                    "vm {vm_id}: pidfile pid {pid} cannot be identified ({e}); {UNIDENTIFIED}"
                )))
            }
        }
        self.release(layout).await?;
        Ok(None)
    }
}

impl FirecrackerLauncher {
    async fn adopt_or_kill(
        &self,
        layout: &VmLayout,
        owner: Owner,
    ) -> Result<Option<(Box<dyn VmHandle>, VmmState)>, DriverError> {
        let (vm_id, pid) = (layout.vm_id(), owner.pid());
        let probe = ApiClient::new(layout.api_socket(), PROBE_TIMEOUT);
        let state = vmm_state(&probe).await;
        let restorable = archive::has_snapshot(layout);
        if let Some(state) = state.filter(|s| *s == VmmState::Running || !restorable) {
            let api = ApiClient::new(layout.api_socket(), self.api_timeout);
            let relays = launcher::bind_relays(self, layout).unwrap_or_else(|e| {
                tracing::error!(vm_id, error = %e, "relays not bound; the guest's host ports stay closed");
                Relays::default()
            });
            let relayed = relays.len();
            let vmm = Vmm::adopted(owner, api).with_relays(relays);
            tracing::info!(vm_id, pid, ?state, relayed, "adopted running vmm");
            return Ok(Some((Box::new(vmm), state)));
        }
        if state.is_some() {
            tracing::warn!(
                vm_id,
                pid,
                "paused vmm beside a restorable snapshot; killing it"
            );
        } else {
            tracing::warn!(vm_id, pid, "vmm api does not answer; killing it");
        }
        Vmm::adopted(owner, probe).terminate(TERMINATE_WAIT).await?;
        Ok(None)
    }
}

const UNIDENTIFIED: &str = "the pidfile's process cannot be identified (the runtime needs \
     CAP_SYS_PTRACE to read /proc/<pid>/root); it may be this vm's vmm, so it is not adopted, \
     signalled or cleaned up, and the vm cannot start until it is gone";

fn read_pid(layout: &VmLayout) -> Option<u32> {
    std::fs::read_to_string(layout.pidfile())
        .ok()?
        .trim()
        .parse()
        .ok()
}

async fn vmm_state(api: &ApiClient) -> Option<VmmState> {
    match api.get("/").await.ok()?.get("state")?.as_str()? {
        "Running" => Some(VmmState::Running),
        "Paused" => Some(VmmState::Paused),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) fn test_guard(layout: &VmLayout) -> crate::driver::launcher::OpGuard {
    use super::config::tests::{base_env, parse};
    let cfg = parse(&base_env()).unwrap();
    let launcher = FirecrackerLauncher::new(cfg, PathBuf::from(super::ident::PROC));
    crate::driver::launcher::OpGuard::new(layout.clone(), std::sync::Arc::new(launcher))
}
