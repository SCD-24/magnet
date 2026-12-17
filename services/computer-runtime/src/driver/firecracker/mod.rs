//! The Firecracker [`VmDriver`]: one jailed (or plain) Firecracker process per running VM, a
//! persistent sparse workspace volume per VM, snapshot hibernate/restore, and archiving to a
//! cold-storage directory.
//!
//! The guest has no network interface: its only paths in and out are the vsock ports of
//! [`vsock`]. The runtime dials the VM daemon through the vsock device, and each guest-to-host
//! port with a configured target ([`config::RelayTargets`]) gets a [`relay`] to that one fixed
//! host address. A jailed VMM runs in its own empty network namespace. The relays belong to
//! the value that drives the VMM and stop when it is dropped; their socket files go with the
//! VM's other sockets ([`layout::VmLayout::sockets`]).
//!
//! The driver is the launcher-independent logic (the per-VM lock, the VM's files, the volume, the
//! shared disk, the identity, the archive, the order of every operation and what a failure leaves
//! behind); what only Firecracker does (the jailer, the VMM process and its API, the network
//! namespace, adopting a VMM an earlier runtime left) is [`launcher::FirecrackerLauncher`], behind
//! [`crate::driver::launcher::VmLauncher`].
//!
//! Two operations on one VM never overlap (a per-VM async mutex); operations on different VMs
//! run concurrently.
//!
//! Failure rule: a dropped (abandoned) call kills the VMM it was driving and removes its
//! partial files, whatever the operation, through the [`OpGuard`] it holds. A call
//! that returns `Err` leaves the VM as it was whenever it can: `pause`, `resume` and a
//! `hibernate` whose snapshot failed before completing (its partial snapshot removed) keep the
//! VMM registered and running (or paused); `archive` and `restore_archived` keep the local
//! files and remove only their partial copies. A VMM that `start`, `restore`, `reset` or
//! `restore_archived` spawned but could not bring up is killed on `Err`, so the VM ends with
//! no VMM, as before the call; so is a VMM whose `hibernate` failed once its snapshot was
//! complete, or whose partial snapshot could not be removed: a VMM and a restorable snapshot
//! never coexist. A snapshot is loaded
//! paused and consumed before the guest is resumed, so no step after the guest runs can fail
//! the call. Once the guest runs (`InstanceStart` or the resume), the VMM is registered and
//! the guard disarmed before any cleanup (deleting the consumed snapshot or the archive copy);
//! a cleanup failure after that point is logged and the call still succeeds.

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

/// How long a killed VMM may take to disappear.
const TERMINATE_WAIT: Duration = Duration::from_secs(10);

/// A VMM this driver drives, with the guest state it last set.
#[derive(Debug)]
struct Registered {
    vmm: Box<dyn VmHandle>,
    state: VmmState,
}

/// Runs VMs as Firecracker microVMs. See the module docs. Named for what it does (it drives VM
/// images through a [`VmLauncher`]), not for the hypervisor; the Firecracker parts are the launcher.
#[derive(Debug)]
pub struct ImageDriver {
    cfg: FirecrackerConfig,
    /// The hypervisor-specific steps: everything not about files, locks and order.
    launcher: Arc<dyn VmLauncher>,
    /// The host programs that copy, build and check disk images.
    tools: Arc<dyn HostTools>,
    vms: Mutex<HashMap<String, Registered>>,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl ImageDriver {
    /// Checks the host ([`host::check`]: binaries, `/dev/kvm`, directories), then adopts the
    /// VMMs a previous run left alive and kills those whose API no longer answers.
    pub async fn new(cfg: FirecrackerConfig) -> Result<Self, DriverError> {
        host::check(&cfg, Path::new(host::KVM))?;
        Self::open(cfg).await
    }

    /// [`Self::new`] without the host checks: creates the state directory and adopts.
    pub(crate) async fn open(cfg: FirecrackerConfig) -> Result<Self, DriverError> {
        Self::open_in(cfg, PathBuf::from(ident::PROC)).await
    }

    /// [`Self::open`], identifying adopted pids under `proc`.
    pub(crate) async fn open_in(
        cfg: FirecrackerConfig,
        proc: PathBuf,
    ) -> Result<Self, DriverError> {
        let launcher = Arc::new(FirecrackerLauncher::new(cfg.clone(), proc));
        Self::with_launcher(cfg, launcher).await
    }

    /// A driver whose VMs `launcher` runs, with `cfg` laying out their files; adopts what the
    /// launcher finds from a previous run.
    pub(crate) async fn with_launcher(
        cfg: FirecrackerConfig,
        launcher: Arc<dyn VmLauncher>,
    ) -> Result<Self, DriverError> {
        Self::with_parts(cfg, launcher, Arc::new(LinuxHostTools)).await
    }

    /// [`Self::with_launcher`] with the host tools `tools` instead of the Linux ones.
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

    /// The configuration the driver runs with.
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

    /// Takes the VM's VMM out of the registry; an operation hands it to its guard.
    fn take(&self, vm_id: &str) -> Option<Registered> {
        self.registry().remove(vm_id)
    }

    fn put(&self, vm_id: &str, vmm: Box<dyn VmHandle>, state: VmmState) {
        self.registry()
            .insert(vm_id.to_string(), Registered { vmm, state });
    }

    /// Serialises operations on one VM.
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

    /// Takes the VM's lock, logs `op` and [`Self::reconcile`]s the VM.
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

    /// Logs, serialises and runs one operation, after [`Self::reconcile`] made the registry
    /// agree with the pidfile.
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
        self.run("destroy", vm, self.destroy_locked(vm)).await
    }
    /// Reads the VM's identity expiry record ([`renewal::due`]); needs no lock, since the
    /// record is replaced by a rename.
    async fn renewal_due(&self, vm: &VmSpec) -> Result<Option<&'static str>, DriverError> {
        let due = renewal::due(&self.layout(vm)?, SystemTime::now())?;
        Ok(due.map(renewal::Due::as_str))
    }
    /// Reads the image's manifest ([`bringup::image_digest`]); needs no lock.
    async fn image_digest(&self, vm: &VmSpec) -> Result<Option<String>, DriverError> {
        bringup::image_digest(&self.cfg, &vm.image_version)
    }
    /// True iff the registry holds the VM's VMM running or paused, or the VM has an unregistered
    /// VMM in flight (see [`VmLauncher::in_flight`]), the same rule [`Observe::observe`] applies. Reads the
    /// registry and the filesystem: no guest call, and it never waits on a VM's lock.
    async fn has_vmm(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        let registered = self
            .registry()
            .get(&vm.id)
            .is_some_and(|r| matches!(r.state, VmmState::Running | VmmState::Paused));
        Ok(registered || self.launcher.in_flight(&self.layout(vm)?))
    }
    /// True iff the VM has a local snapshot and its workspace volume (the rule
    /// [`Observe::observe`] reports), or is archived ([`archive::archived`]) with a manifest
    /// that records a snapshot. Reads the local filesystem and the cold-tier marker and
    /// manifest (the archive directory is a mounted path, no object-store call): no guest call,
    /// and it never waits on a VM's lock. Errs when a local snapshot is absent and the cold
    /// tier is unavailable, so a caller cannot read that as "no snapshot".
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
    /// Reads the volume's superblock; needs no lock, and `None` while there is no local volume.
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
    /// Reads the registry and the filesystem. A VMM that is not registered but whose pidfile
    /// names a live process with an API socket belongs to an operation in flight and observes
    /// as running.
    async fn observe(&self, vm: &VmSpec) -> Result<Observed, DriverError> {
        let layout = self.layout(vm)?;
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

/// A local snapshot, with the workspace volume it resumes onto.
fn local_snapshot(layout: &VmLayout) -> bool {
    archive::has_snapshot(layout) && layout.workspace().exists()
}

#[cfg(test)]
#[path = "driver_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "host_tools_use_tests.rs"]
mod host_tools_use_tests;
