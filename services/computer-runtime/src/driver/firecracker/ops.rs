use super::layout::VmLayout;
use super::{archive, files, renewal};
use super::{ImageDriver, TERMINATE_WAIT};
use crate::driver::launcher::OpGuard;
use crate::driver::{ColdBootReason, DriverError, DriverErrorKind, Restored, VmSpec, VmmState};
use crate::metrics::{Outcome, Phase, Series};

impl ImageDriver {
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
        let result = guard.set_vmm(reg.vmm).set_paused(paused).await;
        match result {
            Ok(()) => self.finish(guard, &layout, want),
            Err(e) => Err(self.keep(guard, &layout, reg.state, e)),
        }
    }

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
        guard.set_vmm(reg.vmm);
        let synced = match self.snapshot(&mut guard, &layout, &mut state).await {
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

    async fn snapshot(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        state: &mut VmmState,
    ) -> Result<(), DriverError> {
        let dir = layout.snapshot_dir();
        let (vmstate, mem) = (layout.snapshot_vmstate(), layout.snapshot_mem());
        let (vmstate_tmp, mem_tmp) = (vmstate.with_extension("tmp"), mem.with_extension("tmp"));
        guard.track_temp(vmstate_tmp.clone());
        guard.track_temp(mem_tmp.clone());
        files::remove(&dir).await?;
        let vmm = guard.vmm_mut().ok_or_else(|| no_vmm_held(layout))?;
        if *state == VmmState::Running {
            vmm.set_paused(true).await?;
            *state = VmmState::Paused;
        }
        files::mkdir(&dir)?;
        self.launcher.own(&dir)?;
        let vmm = guard.vmm_mut().ok_or_else(|| no_vmm_held(layout))?;
        vmm.snapshot(layout, &vmstate_tmp, &mem_tmp).await?;
        files::sync(vec![vmstate_tmp.clone(), mem_tmp.clone()]).await?;
        files::rename(&mem_tmp, &mem)?;
        files::rename(&vmstate_tmp, &vmstate)
    }

    pub(super) async fn restore_locked(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        let layout = self.layout(vm)?;
        if self.answers(&layout).await {
            return Ok(Restored::Guest);
        }
        self.kill(&layout).await?;
        if !archive::has_snapshot(&layout) {
            return Err(DriverError::new(format!(
                "restore: vm {} has no snapshot",
                vm.id
            )));
        }
        if renewal::restore_refused(&layout)? {
            self.rebuild(vm, &layout).await?;
            return Ok(Restored::ColdBoot(ColdBootReason::IdentityRenewal));
        }
        let mut guard = self.guard(&layout);
        match self.load_snapshot(&mut guard, &layout).await {
            Ok(()) => {}
            Err(e) => {
                let reason = self.unusable(&mut guard, &layout, e).await?;
                guard.disarm();
                self.rebuild(vm, &layout).await?;
                self.tidy(&layout, true, false).await;
                return Ok(Restored::ColdBoot(reason));
            }
        }
        self.finish(guard, &layout, VmmState::Running)?;
        self.tidy(&layout, true, false).await;
        Ok(Restored::Guest)
    }

    async fn unusable(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        e: DriverError,
    ) -> Result<ColdBootReason, DriverError> {
        let DriverErrorKind::SnapshotUnusable(reason) = e.kind() else {
            return Err(e);
        };
        tracing::warn!(
            vm_id = layout.vm_id(),
            reason = reason.as_str(),
            error = %e.message(),
            "restore fell back to a cold boot"
        );
        if let Some(vmm) = guard.take_vmm() {
            vmm.terminate(TERMINATE_WAIT).await?;
        }
        self.release(layout).await?;
        if reason == ColdBootReason::SnapshotRejected {
            let kept = archive::quarantine(layout).await?;
            tracing::warn!(vm_id = layout.vm_id(), path = %kept.display(), "snapshot quarantined");
        }
        Ok(reason)
    }

    pub(super) async fn reset_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        self.kill(&layout).await?;
        self.rebuild(vm, &layout).await
    }

    async fn rebuild(&self, vm: &VmSpec, layout: &VmLayout) -> Result<(), DriverError> {
        let copy = archive::for_boot(&self.cfg, layout)?;
        files::remove(&layout.snapshot_dir()).await?;
        let mut guard = self.guard(layout);
        self.boot(&mut guard, layout, vm, copy.as_ref()).await?;
        self.finish(guard, layout, VmmState::Running)?;
        self.tidy(layout, false, copy.is_some()).await;
        Ok(())
    }

    pub(super) async fn stop_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        self.kill(&layout).await
    }

    pub(super) async fn archive_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        if self.registry().contains_key(&vm.id) {
            return Err(DriverError::new(format!(
                "archive: vm {} has a running vmm",
                vm.id
            )));
        }
        let mut guard = self.guard(&layout);
        archive::archive(&*self.tools, &self.cfg, &layout, &mut guard).await?;
        guard.disarm();
        Ok(())
    }

    pub(super) async fn destroy_locked(&self, vm: &VmSpec) -> Result<(), DriverError> {
        let layout = self.layout(vm)?;
        archive::cold_tier(&self.cfg)?;
        self.kill(&layout).await?;
        files::remove(layout.vm_dir()).await?;
        archive::discard(&self.cfg, &vm.id).await?;
        archive::clean_tmp(&self.cfg, &vm.id).await
    }

    pub(super) async fn restore_archived_locked(
        &self,
        vm: &VmSpec,
    ) -> Result<Restored, DriverError> {
        let layout = self.layout(vm)?;
        let manifest = archive::complete(&self.cfg, &vm.id)?;
        if self.answers(&layout).await {
            self.tidy(&layout, false, manifest.is_some()).await;
            return Ok(Restored::Guest);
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
        self.tidy(&layout, snapshot_consumed(restored), true).await;
        Ok(restored)
    }

    async fn bring_back(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        vm: &VmSpec,
        manifest: &archive::Manifest,
    ) -> Result<Restored, DriverError> {
        let fetch = !layout.workspace().exists();
        let snapshot = if fetch {
            manifest.has_snapshot
        } else {
            archive::has_snapshot(layout)
        };
        let restore = snapshot && !renewal::restore_refused(layout)?;
        if fetch {
            files::remove(&layout.snapshot_dir()).await?;
            files::mkdir(layout.root())?;
            let since = tokio::time::Instant::now();
            let fetched =
                archive::fetch(&*self.tools, &self.cfg, layout, manifest, restore, guard).await;
            let series = Series::new(Phase::ArchiveFetch).outcome(Outcome::of(&fetched));
            crate::metrics::global().observe(series, since.elapsed());
            fetched?;
        }
        if restore {
            match self.load_snapshot(guard, layout).await {
                Ok(()) => return Ok(Restored::Guest),
                Err(e) => {
                    let reason = self.unusable(guard, layout, e).await?;
                    self.boot(guard, layout, vm, None).await?;
                    return Ok(Restored::ColdBoot(reason));
                }
            }
        }
        let reason = if snapshot {
            ColdBootReason::IdentityRenewal
        } else {
            ColdBootReason::NoSnapshot
        };
        self.boot(guard, layout, vm, None).await?;
        Ok(Restored::ColdBoot(reason))
    }

    pub(super) async fn answers(&self, layout: &VmLayout) -> bool {
        let probe = self.registry().get(layout.vm_id()).map(|r| r.vmm.probe());
        match probe {
            Some(probe) => probe.responds().await,
            None => false,
        }
    }

    pub(super) async fn kill(&self, layout: &VmLayout) -> Result<(), DriverError> {
        if let Some(reg) = self.take(layout.vm_id()) {
            reg.vmm.terminate(TERMINATE_WAIT).await?;
        }
        self.release(layout).await
    }

    pub(super) async fn release(&self, layout: &VmLayout) -> Result<(), DriverError> {
        self.launcher.release(layout).await
    }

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

fn snapshot_consumed(restored: Restored) -> bool {
    match restored {
        Restored::Guest => true,
        Restored::ColdBoot(reason) => !matches!(
            reason,
            ColdBootReason::IdentityRenewal | ColdBootReason::NoSnapshot
        ),
    }
}

fn no_vmm_held(layout: &VmLayout) -> DriverError {
    DriverError::new(format!("vm {}: no vmm held", layout.vm_id()))
}

fn no_vmm(op: &str, vm: &VmSpec) -> DriverError {
    DriverError::new(format!("{op}: vm {} has no vmm", vm.id))
}

#[cfg(test)]
#[path = "ops_tests.rs"]
pub(super) mod tests;

#[cfg(test)]
#[path = "restore_fallback_tests.rs"]
mod restore_fallback_tests;

#[cfg(test)]
#[path = "hibernate_tests.rs"]
mod hibernate_tests;

#[cfg(test)]
#[path = "size_boot_tests.rs"]
mod size_boot_tests;

#[cfg(test)]
mod destroy_tests {
    use std::path::PathBuf;

    use super::super::archive::{self, tests::env, tests::hibernated};
    use super::super::config::FirecrackerConfig;
    use super::super::layout::{self as paths, VmLayout};
    use super::super::process::tests::assert_killed;
    use super::super::tests::{driver, layout, register_stand_in, spec, ID};
    use super::super::ImageDriver;
    use crate::driver::{Observe, Observed, VmDriver, VmmState};

    const OTHER: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCE";

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Start {
        Running,
        Paused,
        Hibernated,
        Archived,
        Failed,
    }

    const STARTS: [Start; 5] = [
        Start::Running,
        Start::Paused,
        Start::Hibernated,
        Start::Archived,
        Start::Failed,
    ];

    async fn bring(d: &ImageDriver, l: &VmLayout, start: Start) -> Option<u32> {
        let snapshot = matches!(start, Start::Hibernated | Start::Archived);
        hibernated(l, snapshot);
        match start {
            Start::Running => Some(register_stand_in(d, l, VmmState::Running)),
            Start::Paused => Some(register_stand_in(d, l, VmmState::Paused)),
            Start::Hibernated => None,
            Start::Archived => {
                d.archive(&spec(ID)).await.unwrap();
                None
            }
            Start::Failed => {
                std::fs::write(l.rootfs(), b"rootfs").unwrap();
                std::fs::create_dir_all(l.snapshot_consumed()).unwrap();
                let pid = register_stand_in(d, l, VmmState::Running);
                let pid_t = libc::pid_t::try_from(pid).unwrap();
                // SAFETY: kill(2) takes plain integers and touches no memory of this process.
                assert_eq!(unsafe { libc::kill(pid_t, libc::SIGKILL) }, 0);
                Some(pid)
            }
        }
    }

    fn owned(l: &VmLayout) -> Vec<PathBuf> {
        vec![
            l.workspace(),
            l.volume_id(),
            l.snapshot_dir(),
            l.snapshot_consumed(),
            l.rootfs(),
            l.config_drive(),
            l.identity_expiry(),
            l.kernel(),
            l.run_dir(),
            l.root().to_path_buf(),
            l.vm_dir().to_path_buf(),
        ]
    }

    fn tmp_dir(cfg: &FirecrackerConfig, id: &str) -> PathBuf {
        cfg.archive_dir.join(format!("{id}.tmp-x"))
    }

    fn leave_leftovers(cfg: &FirecrackerConfig, l: &VmLayout) {
        for file in [l.config_drive(), l.identity_expiry(), l.kernel()] {
            std::fs::write(file, b"left").unwrap();
        }
        std::fs::create_dir_all(l.run_dir()).unwrap();
        for id in [ID, OTHER] {
            std::fs::create_dir_all(tmp_dir(cfg, id)).unwrap();
        }
    }

    async fn assert_destroyed(d: &ImageDriver, cfg: &FirecrackerConfig, l: &VmLayout, at: &str) {
        let left: Vec<_> = owned(l).into_iter().filter(|p| p.exists()).collect();
        assert!(left.is_empty(), "{at}: left {left:?}");
        let cold = paths::archive_dir(cfg, ID).unwrap();
        assert!(!cold.exists(), "{at}: archive left");
        assert!(!tmp_dir(cfg, ID).exists(), "{at}: interrupted archive left");
        assert!(!d.registry().contains_key(ID), "{at}: still registered");
        assert_eq!(d.observe(&spec(ID)).await.unwrap(), Observed::default());
    }

    #[tokio::test]
    async fn destroy_removes_the_vm_for_good_from_every_state() {
        for start in STARTS {
            let env = env();
            let d = driver(&env).await;
            let l = layout(&env);
            let other = VmLayout::new(&env.cfg, OTHER).unwrap();
            hibernated(&other, true);
            d.archive(&spec(OTHER)).await.unwrap();
            let pid = bring(&d, &l, start).await;
            assert!(start != Start::Archived || archive::archived(&env.cfg, &l).unwrap());
            leave_leftovers(&env.cfg, &l);

            for round in 0..2 {
                d.destroy(&spec(ID)).await.unwrap();
                assert_destroyed(&d, &env.cfg, &l, &format!("{start:?} round {round}")).await;
            }
            if let Some(pid) = pid {
                assert_killed(pid).await;
            }
            assert!(archive::archived(&env.cfg, &other).unwrap(), "{start:?}");
            assert!(
                tmp_dir(&env.cfg, OTHER).exists(),
                "{start:?}: other's tmp dir"
            );
        }
    }

    #[tokio::test]
    async fn destroy_without_the_cold_tier_fails_and_keeps_everything() {
        let env = env();
        let d = driver(&env).await;
        let l = layout(&env);
        hibernated(&l, true);
        std::fs::remove_file(env.cfg.archive_dir.join(archive::COLD_TIER_MARKER)).unwrap();
        let err = d.destroy(&spec(ID)).await.unwrap_err();
        assert!(err.message().contains("cold tier unavailable"), "{err}");
        assert!(owned(&l).iter().take(3).all(|p| p.exists()));
    }

    #[tokio::test]
    async fn destroy_of_a_vm_never_seen_succeeds() {
        let env = env();
        let d = driver(&env).await;
        d.destroy(&spec(ID)).await.unwrap();
        assert_eq!(d.observe(&spec(ID)).await.unwrap(), Observed::default());
    }
}
