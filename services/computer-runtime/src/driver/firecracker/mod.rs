pub mod api;
pub mod archive;
pub mod config;
pub mod files;
pub mod grow;
pub mod host;
pub mod ident;
pub mod identity;
pub mod launcher;
pub mod layout;
pub mod net;
pub mod process;
pub mod renewal;
pub mod size;
pub mod transport;
pub mod uffd;
pub mod vsock;

mod adopt;
mod bringup;
mod ops;
mod rootfs;
mod shared_disk;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use tokio::sync::OwnedMutexGuard;

use self::config::FirecrackerConfig;
use self::launcher::FirecrackerLauncher;
use self::layout::VmLayout;
use super::host_tools::{HostTools, LinuxHostTools};
use super::launcher::{OpGuard, VmHandle, VmLauncher};
use super::{DriverError, Observe, Observed, Restored, VmDriver, VmSpec, VmmState};

const TERMINATE_WAIT: Duration = Duration::from_secs(10);

#[derive(Debug)]
struct Registered {
    vmm: Box<dyn VmHandle>,
    state: VmmState,
}

#[derive(Debug)]
pub struct ImageDriver {
    cfg: FirecrackerConfig,
    launcher: Arc<dyn VmLauncher>,
    tools: Arc<dyn HostTools>,
    vms: Mutex<HashMap<String, Registered>>,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl ImageDriver {
    pub async fn new(cfg: FirecrackerConfig) -> Result<Self, DriverError> {
        host::check(&cfg, Path::new(host::KVM))?;
        Self::open(cfg).await
    }

    pub(crate) async fn open(cfg: FirecrackerConfig) -> Result<Self, DriverError> {
        Self::open_in(cfg, PathBuf::from(ident::PROC)).await
    }

    pub(crate) async fn open_in(
        cfg: FirecrackerConfig,
        proc: PathBuf,
    ) -> Result<Self, DriverError> {
        let launcher = Arc::new(FirecrackerLauncher::new(cfg.clone(), proc));
        Self::with_launcher(cfg, launcher).await
    }

    pub(crate) async fn with_launcher(
        cfg: FirecrackerConfig,
        launcher: Arc<dyn VmLauncher>,
    ) -> Result<Self, DriverError> {
        Self::with_parts(cfg, launcher, Arc::new(LinuxHostTools)).await
    }

    pub(crate) async fn with_parts(
        cfg: FirecrackerConfig,
        launcher: Arc<dyn VmLauncher>,
        tools: Arc<dyn HostTools>,
    ) -> Result<Self, DriverError> {
        files::mkdir(&cfg.state_dir)?;
        let driver = Self {
            cfg,
            launcher,
            tools,
            vms: Mutex::default(),
            locks: Mutex::default(),
        };
        driver.adopt().await?;
        Ok(driver)
    }

    #[must_use]
    pub fn config(&self) -> &FirecrackerConfig {
        &self.cfg
    }

    fn layout(&self, vm: &VmSpec) -> Result<VmLayout, DriverError> {
        VmLayout::new(&self.cfg, &vm.id)
    }

    fn guard(&self, layout: &VmLayout) -> OpGuard {
        OpGuard::new(layout.clone(), self.launcher.clone())
    }

    fn registry(&self) -> MutexGuard<'_, HashMap<String, Registered>> {
        self.vms
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn take(&self, vm_id: &str) -> Option<Registered> {
        self.registry().remove(vm_id)
    }

    fn put(&self, vm_id: &str, vmm: Box<dyn VmHandle>, state: VmmState) {
        self.registry()
            .insert(vm_id.to_string(), Registered { vmm, state });
    }

    pub(super) fn prune_dead(&self, vm_id: &str) -> bool {
        let dead = {
            let mut vms = self.registry();
            let exited = vms.get_mut(vm_id).is_some_and(|reg| !reg.vmm.is_alive());
            if exited {
                vms.remove(vm_id)
            } else {
                None
            }
        };
        if let Some(dead) = dead {
            tracing::warn!(
                vm_id,
                pid = dead.vmm.pid(),
                state = ?dead.state,
                "registered vmm exited; removed dead handle"
            );
            drop(dead);
            true
        } else {
            false
        }
    }

    fn prune_lock(&self, vm_id: &str) {
        let mut locks = self
            .locks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if locks
            .get(vm_id)
            .is_some_and(|lock| Arc::strong_count(lock) == 1)
        {
            locks.remove(vm_id);
        }
    }

    async fn lock(&self, vm_id: &str) -> OwnedMutexGuard<()> {
        let lock = self
            .locks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(vm_id.to_string())
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    async fn enter(
        &self,
        op: &'static str,
        vm: &VmSpec,
    ) -> (OwnedMutexGuard<()>, Result<(), DriverError>) {
        let lock = self.lock(&vm.id).await;
        tracing::info!(vm_id = %vm.id, op, "driver op");
        let reconciled = match self.layout(vm) {
            Ok(layout) => self.reconcile(&layout).await,
            Err(e) => Err(e),
        };
        (lock, reconciled)
    }

    async fn run<'a, F, T>(
        &'a self,
        op: &'static str,
        vm: &'a VmSpec,
        f: F,
    ) -> Result<T, DriverError>
    where
        F: std::future::Future<Output = Result<T, DriverError>> + Send + 'a,
    {
        let (_lock, reconciled) = Box::pin(self.enter(op, vm)).await;
        let result = match reconciled {
            Ok(()) => f.await,
            Err(e) => Err(e),
        };
        match &result {
            Ok(_) => tracing::info!(vm_id = %vm.id, op, "driver op done"),
            Err(e) => tracing::warn!(vm_id = %vm.id, op, error = %e, "driver op failed"),
        }
        result
    }
}

#[async_trait]
impl VmDriver for ImageDriver {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("start", vm, self.start_locked(vm)).await
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("pause", vm, self.set_paused(vm, true)).await
    }
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("resume", vm, self.set_paused(vm, false)).await
    }
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("hibernate", vm, self.hibernate_locked(vm)).await
    }
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.run("restore", vm, self.restore_locked(vm)).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("reset", vm, self.reset_locked(vm)).await
    }
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("stop", vm, self.stop_locked(vm)).await
    }
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("archive", vm, self.archive_locked(vm)).await
    }
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.run("restore_archived", vm, self.restore_archived_locked(vm))
            .await
    }
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let res = self.run("destroy", vm, self.destroy_locked(vm)).await;
        if res.is_ok() {
            self.prune_lock(&vm.id);
        }
        res
    }
    async fn renewal_due(&self, vm: &VmSpec) -> Result<Option<&'static str>, DriverError> {
        let due = renewal::due(&self.layout(vm)?, SystemTime::now())?;
        Ok(due.map(renewal::Due::as_str))
    }
    async fn image_digest(&self, vm: &VmSpec) -> Result<Option<String>, DriverError> {
        bringup::image_digest(&self.cfg, &vm.image_version)
    }
    async fn has_vmm(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        self.prune_dead(&vm.id);
        let registered = self
            .registry()
            .get(&vm.id)
            .is_some_and(|r| matches!(r.state, VmmState::Running | VmmState::Paused));
        Ok(registered || self.launcher.in_flight(&self.layout(vm)?))
    }
    async fn has_snapshot(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        let layout = self.layout(vm)?;
        if local_snapshot(&layout) {
            return Ok(true);
        }
        if layout.workspace().exists() {
            return Ok(false);
        }
        Ok(archive::complete(&self.cfg, &vm.id)?.is_some_and(|m| m.has_snapshot))
    }
    fn size_limits(&self) -> crate::size::SizeLimits {
        self.cfg.size_limits()
    }
    async fn workspace_gib(&self, vm: &VmSpec) -> Result<Option<u32>, DriverError> {
        let volume = self.layout(vm)?.workspace();
        if !volume.exists() {
            return Ok(None);
        }
        grow::filesystem_gib(&volume)
    }
}

#[async_trait]
impl Observe for ImageDriver {
    async fn observe(&self, vm: &VmSpec) -> Result<Observed, DriverError> {
        let layout = self.layout(vm)?;
        self.prune_dead(&vm.id);
        let registered = self.registry().get(&vm.id).map(|r| r.state);
        let vmm = registered.unwrap_or_else(|| {
            if self.launcher.in_flight(&layout) {
                VmmState::Running
            } else {
                VmmState::None
            }
        });
        let local_id = std::fs::read_to_string(layout.volume_id()).ok();
        let volume_id = match local_id {
            Some(id) => Some(id.trim().to_string()),
            None => archive::archived_volume_id(&self.cfg, &vm.id)?,
        };
        Ok(Observed {
            vmm,
            snapshot: local_snapshot(&layout),
            archived: archive::archived(&self.cfg, &layout)?,
            volume_id,
        })
    }
}

fn local_snapshot(layout: &VmLayout) -> bool {
    archive::has_snapshot(layout) && layout.workspace().exists()
}

#[cfg(test)]
#[path = "driver_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "host_tools_use_tests.rs"]
mod host_tools_use_tests;
