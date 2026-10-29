//! The operations of [`FirecrackerDriver`]. Each runs under the VM's lock and holds an
//! [`OpGuard`] that is disarmed only once the operation succeeded, or once the guest runs:
//! from then on the VMM is registered, and cleanup failures are logged, never returned.

use super::api::ApiClient;
use super::layout::VmLayout;
use super::{archive, files, net, renewal};
use super::{FirecrackerDriver, OpGuard, TERMINATE_WAIT};
use crate::driver::{DriverError, VmSpec, VmmState};

impl FirecrackerDriver {
    /// Boots from the image unless a registered VMM already answers.
    pub(super) async fn start_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        if self.answers(&layout).await {
            return Ok(());
        }
        self.kill(&layout).await?;
        let copy = archive::for_boot(&self.cfg, &layout)?;
        let mut guard = self.guard(&layout);
        self.boot(&mut guard, &layout, vm, copy.as_ref()).await?;
        self.finish(guard, &layout, VmmState::Running)?;
        self.tidy(&layout, false, copy.is_some()).await;
        Ok(())
    }

    /// `PATCH /vm`; `Ok` without a request when the guest is already in that state. On `Err`
    /// the VMM stays registered as it was.
    pub(super) async fn set_paused(&self, vm: &VmSpec, paused: bool) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        let want = if paused {
            VmmState::Paused
        } else {
            VmmState::Running
        };
        let Some(reg) = self.take(&vm.id) else {
            return Err(no_vmm(if paused { "pause" } else { "resume" }, vm));
        };
        if reg.state == want {
            self.put(&vm.id, reg.vmm, want);
            return Ok(());
        }
        let mut guard = self.guard(&layout);
        let result = guard.set_vmm(reg.vmm).api().set_paused(paused).await;
        match result {
            Ok(()) => self.finish(guard, &layout, want),
            Err(e) => Err(self.keep(guard, &layout, reg.state, e)),
        }
    }

    /// Pauses if needed, snapshots to `snapshot/*.tmp`, renames into place, then kills the
    /// VMM and releases its network. Without a VMM, `Ok` once an existing snapshot and the VM
    /// root are fsynced (a retry makes an earlier call's renames durable). The snapshot is
    /// complete once `vmstate` is renamed into place; from then on the VMM is killed whatever
    /// fails (the `snapshot/` fsync, the release), so a guest never runs beside it; a failed
    /// kill keeps its pidfile, sockets and network. A failure before that removes the partial
    /// snapshot and keeps the VMM registered (paused once the pause went through), or kills the
    /// VMM too when the removal fails.
    pub(super) async fn hibernate_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        let Some(reg) = self.take(&vm.id) else {
            if !archive::has_snapshot(&layout) {
                return Err(no_vmm("hibernate", vm));
            }
            return files::sync(vec![layout.snapshot_dir(), layout.root().to_path_buf()]).await;
        };
        let mut guard = self.guard(&layout);
        let dir = layout.snapshot_dir();
        let mut state = reg.state;
        let api = guard.set_vmm(reg.vmm).api().clone();
        let synced = match self.snapshot(&mut guard, &layout, &api, &mut state).await {
            Ok(()) => files::sync(vec![dir.clone()]).await,
            Err(e) => match files::remove(&dir).await {
                Ok(()) => return Err(self.keep(guard, &layout, state, e)),
                Err(rm) => {
                    let msg = "removing partial snapshot failed; killing the vmm";
                    tracing::warn!(vm_id = %vm.id, error = %rm, "{msg}");
                    Err(e)
                }
            },
        };
        if let Some(vmm) = guard.take_vmm() {
            if let Err(e) = vmm.terminate(TERMINATE_WAIT).await {
                guard.disarm();
                return Err(e);
            }
        }
        self.release(&layout).await?;
        guard.disarm();
        synced
    }

    /// Pauses the guest if `state` is running, then writes a complete snapshot: `mem` and
    /// `vmstate` created as temp files, synced and renamed into a fresh `snapshot/`.
    async fn snapshot(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        api: &ApiClient,
        state: &mut VmmState,
    ) -> Result<(), DriverError> {
        let dir = layout.snapshot_dir();
        let (vmstate, mem) = (layout.snapshot_vmstate(), layout.snapshot_mem());
        let (vmstate_tmp, mem_tmp) = (vmstate.with_extension("tmp"), mem.with_extension("tmp"));
        guard.track_temp(vmstate_tmp.clone());
        guard.track_temp(mem_tmp.clone());
        files::remove(&dir).await?;
        if *state == VmmState::Running {
            api.set_paused(true).await?;
            *state = VmmState::Paused;
        }
        files::mkdir(&dir)?;
        files::own(&self.cfg, &dir)?;
        api.snapshot_create(&layout.api_path(&vmstate_tmp)?, &layout.api_path(&mem_tmp)?)
            .await?;
        files::sync(vec![vmstate_tmp.clone(), mem_tmp.clone()]).await?;
        files::rename(&mem_tmp, &mem)?;
        files::rename(&vmstate_tmp, &vmstate)
    }

    /// Restores from the local snapshot unless a registered VMM already answers; cold-boots
    /// instead, as a reset does, when the identity the snapshot's guest serves is due for
    /// renewal ([`renewal::restore_refused`]).
    pub(super) async fn restore_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        if self.answers(&layout).await {
            return Ok(());
        }
        self.kill(&layout).await?;
        if !archive::has_snapshot(&layout) {
            return Err(DriverError::new(format!(
                "restore: vm {} has no snapshot",
                vm.id
            )));
        }
        if renewal::restore_refused(&layout)? {
            return self.rebuild(vm, &layout).await;
        }
        let mut guard = self.guard(&layout);
        self.load_snapshot(&mut guard, &layout).await?;
        self.finish(guard, &layout, VmmState::Running)?;
        self.tidy(&layout, true, false).await;
        Ok(())
    }

    /// Kills any VMM, then [`Self::rebuild`]s the VM.
    pub(super) async fn reset_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        self.kill(&layout).await?;
        self.rebuild(vm, &layout).await
    }

    /// With no VMM: drops the snapshot and rootfs copy, then boots from the image (fetching an
    /// archived volume back when there is no local one) and discards any archive copy.
    async fn rebuild(&self, vm: &VmSpec, layout: &VmLayout) -> Result<(), DriverError> {
        let copy = archive::for_boot(&self.cfg, layout)?;
        files::remove(&layout.snapshot_dir()).await?;
        files::remove(&layout.rootfs()).await?;
        let mut guard = self.guard(layout);
        self.boot(&mut guard, layout, vm, copy.as_ref()).await?;
        self.finish(guard, layout, VmmState::Running)?;
        self.tidy(layout, false, copy.is_some()).await;
        Ok(())
    }

    /// Kills any VMM and releases its runtime resources; files stay.
    pub(super) async fn stop_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        self.kill(&layout).await
    }

    /// Refuses while a VMM is registered; see [`archive::archive`].
    pub(super) async fn archive_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        if self.registry().contains_key(&vm.id) {
            return Err(DriverError::new(format!(
                "archive: vm {} has a running vmm",
                vm.id
            )));
        }
        let mut guard = self.guard(&layout);
        archive::archive(&self.cfg, &layout, &mut guard).await?;
        guard.disarm();
        Ok(())
    }

    /// Brings the archive back ([`Self::bring_back`]); the archive is deleted once the VM is
    /// up.
    pub(super) async fn restore_archived_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        let manifest = archive::complete(&self.cfg, &vm.id)?;
        if self.answers(&layout).await {
            self.tidy(&layout, false, manifest.is_some()).await;
            return Ok(());
        }
        let Some(manifest) = manifest else {
            return Err(DriverError::nothing_archived(format!(
                "restore_archived: vm {} has nothing archived",
                vm.id
            )));
        };
        self.kill(&layout).await?;
        let mut guard = self.guard(&layout);
        let restored = self.bring_back(&mut guard, &layout, vm, &manifest).await?;
        self.finish(guard, &layout, VmmState::Running)?;
        self.tidy(&layout, restored, true).await;
        Ok(())
    }

    /// Fetches the archive back unless a local volume (never older) exists, then restores the
    /// snapshot if there is one whose identity is not due for renewal
    /// ([`renewal::restore_refused`]; a refused snapshot is not fetched), else cold-boots.
    /// Returns whether the snapshot was restored.
    async fn bring_back(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        vm: &VmSpec,
        manifest: &archive::Manifest,
    ) -> Result<bool, DriverError> {
        let fetch = !layout.workspace().exists();
        let snapshot = if fetch {
            manifest.has_snapshot
        } else {
            archive::has_snapshot(layout)
        };
        let restore = snapshot && !renewal::restore_refused(layout)?;
        if fetch {
            files::remove(&layout.snapshot_dir()).await?;
            files::remove(&layout.rootfs()).await?;
            files::mkdir(layout.root())?;
            archive::fetch(&self.cfg, layout, manifest, restore, guard).await?;
        }
        if restore {
            self.load_snapshot(guard, layout).await?;
        } else {
            self.boot(guard, layout, vm, None).await?;
        }
        Ok(restore)
    }

    /// Whether a registered VMM answers its API.
    pub(super) async fn answers(&self, layout: &VmLayout) -> bool {
        let api = self
            .registry()
            .get(layout.vm_id())
            .map(|r| r.vmm.api().clone());
        match api {
            Some(api) => api.get("/").await.is_ok(),
            None => false,
        }
    }

    /// Kills the registered VMM, if any, and releases the VM's runtime resources. A failed
    /// kill releases nothing.
    pub(super) async fn kill(&self, layout: &VmLayout) -> Result<(), DriverError> {
        if let Some(reg) = self.take(layout.vm_id()) {
            reg.vmm.terminate(TERMINATE_WAIT).await?;
        }
        self.release(layout).await
    }

    /// Deletes the VM's network namespace, sockets (relay sockets included) and pidfile. Runs
    /// only once no VMM of the VM is held, so no relay of its own still listens there.
    pub(super) async fn release(&self, layout: &VmLayout) -> Result<(), DriverError> {
        if self.cfg.network {
            net::down(layout.vm_id()).await?;
        }
        let mut owned = layout.sockets();
        owned.push(layout.pidfile());
        for path in &owned {
            files::remove(path).await?;
        }
        Ok(())
    }

    /// After an `Err` that left the VMM usable: registers it back in `state`, disarms the
    /// guard and returns `e`.
    fn keep(
        &self,
        mut guard: OpGuard,
        layout: &VmLayout,
        state: VmmState,
        e: DriverError,
    ) -> DriverError {
        if let Some(vmm) = guard.take_vmm() {
            self.put(layout.vm_id(), vmm, state);
        }
        guard.disarm();
        e
    }

    /// Registers the guard's VMM in `state` and disarms the guard.
    fn finish(
        &self,
        mut guard: OpGuard,
        layout: &VmLayout,
        state: VmmState,
    ) -> Result<(), DriverError> {
        let vmm = guard.take_vmm().ok_or_else(|| {
            DriverError::new(format!("vm {}: no vmm to register", layout.vm_id()))
        })?;
        self.put(layout.vm_id(), vmm, state);
        guard.disarm();
        Ok(())
    }
}

fn no_vmm(op: &str, vm: &VmSpec) -> DriverError {
    DriverError::new(format!("{op}: vm {} has no vmm", vm.id))
}

#[cfg(test)]
#[path = "ops_tests.rs"]
pub(super) mod tests;

#[cfg(test)]
#[path = "hibernate_tests.rs"]
mod hibernate_tests;
