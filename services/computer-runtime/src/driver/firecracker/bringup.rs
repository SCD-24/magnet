//! Bringing a VMM up for [`ImageDriver`]'s operations: a cold boot from the image, or a
//! snapshot restore in which every step that can fail happens before the guest runs.

use std::path::PathBuf;

use super::config::FirecrackerConfig;
use super::layout::{self, VmLayout};
use super::ImageDriver;
use super::{archive, files, grow, identity, rootfs, shared_disk};
use crate::driver::launcher::{self, Machine, OpGuard};
use crate::driver::{ColdBootReason, DriverError, VmSpec};

impl ImageDriver {
    /// Cold boot into `guard`: refuses a size the host lacks the memory for, fetches the volume
    /// back from `manifest` if it is only in cold storage, drops any (now stale) snapshot, ensures
    /// and grows the volume ([`Self::size_volume`]), checks, creates or grows the shared disk
    /// ([`shared_disk::prepare`]), copies the kernel and keeps or copies the rootfs
    /// ([`Self::copy_image`]),
    /// builds the config drive with a fresh identity ([`identity::write_config_drive`]), then
    /// launches and configures the VMM at `vm`'s size.
    pub(super) async fn boot(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        vm: &VmSpec,
        manifest: Option<&archive::Manifest>,
    ) -> Result<(), DriverError> {
        if let Some(mem_mib) = vm.size.and_then(|s| s.mem_mib) {
            self.launcher.check_host_memory(mem_mib)?;
        }
        files::mkdir(layout.root())?;
        if let Some(m) = manifest.filter(|_| !layout.workspace().exists()) {
            archive::fetch(&*self.tools, &self.cfg, layout, m, false, guard).await?;
        }
        files::remove(&layout.snapshot_dir()).await?;
        self.ensure_volume(guard, layout, vm).await?;
        self.size_volume(layout, vm).await?;
        shared_disk::prepare(&*self.tools, &self.cfg, layout, guard).await?;
        self.copy_image(layout, vm).await?;
        for path in [
            layout.kernel(),
            layout.rootfs(),
            layout.workspace(),
            layout.shared_disk(),
        ] {
            self.launcher.own(&path)?;
        }
        identity::write_config_drive(&*self.tools, &self.cfg, layout, vm, guard).await?;
        record_owner(layout, &vm.user_id).await?;
        launcher::launch(&*self.launcher, guard, layout).await?;
        self.configure(guard, layout, vm).await
    }

    /// Copies the kernel from the image, and keeps the root disk or copies it fresh
    /// ([`rootfs::prepare`]). A manifest that cannot be read counts as an image without a digest:
    /// the root disk is copied fresh.
    async fn copy_image(&self, layout: &VmLayout, vm: &VmSpec) -> Result<(), DriverError> {
        let kernel = layout::image_kernel(&self.cfg, &vm.image_version)?;
        files::remove(&layout.kernel()).await?;
        self.tools.copy_sparse(&kernel, &layout.kernel()).await?;
        let image = layout::image_rootfs(&self.cfg, &vm.image_version)?;
        let digest = image_digest(&self.cfg, &vm.image_version).unwrap_or_else(|e| {
            tracing::warn!(vm_id = %vm.id, error = %e, "reading the image digest failed");
            None
        });
        rootfs::prepare(
            &*self.tools,
            layout,
            &image,
            digest.as_deref(),
            vm.fresh_root,
        )
        .await
    }

    /// Grows the volume to what the boot's size asks for, or the default, never down. A grow that
    /// fails fails the boot, unless the size says it is best effort: then the VM boots on the
    /// volume as it is, still usable. A boot with no size (a shared VM) grows to the default, always
    /// best effort.
    async fn size_volume(&self, layout: &VmLayout, vm: &VmSpec) -> Result<(), DriverError> {
        let best_effort = vm.size.is_none_or(|size| size.grow_best_effort);
        let volume = layout.workspace();
        let target = self.cfg.volume_bytes(vm);
        match grow::grow_volume(&*self.tools, &volume, target, self.cfg.grow_timeout()).await {
            Err(e) if best_effort => {
                tracing::warn!(vm_id = %vm.id, error = %e, "booting on the volume as it is");
                Ok(())
            }
            done => done,
        }
    }

    /// Creates the sparse workspace volume (staged as `workspace.ext4.tmp`), at `vm`'s size, and
    /// its id when missing.
    async fn ensure_volume(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        vm: &VmSpec,
    ) -> Result<(), DriverError> {
        let volume = layout.workspace();
        if !volume.exists() {
            let tmp: PathBuf = volume.with_extension("ext4.tmp");
            files::remove(&tmp).await?;
            guard.track_temp(tmp.clone());
            files::create_volume(&*self.tools, &tmp, self.cfg.volume_bytes(vm)).await?;
            files::sync(vec![tmp.clone()]).await?;
            files::rename(&tmp, &volume)?;
            files::remove(&layout.volume_id()).await?;
        }
        if !layout.volume_id().exists() {
            let id = ulid::Ulid::generate().to_string();
            files::write_synced(&layout.volume_id(), id.as_bytes()).await?;
        }
        files::sync(vec![layout.root().to_path_buf()]).await
    }

    /// Configures the launched VMM at `vm`'s size with the VM's disks and starts the guest
    /// ([`crate::driver::launcher::VmHandle::boot`]).
    async fn configure(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
        vm: &VmSpec,
    ) -> Result<(), DriverError> {
        let (vcpus, mem_mib) = self.cfg.machine_of(vm)?;
        let machine = Machine { vcpus, mem_mib };
        let vmm = guard
            .vmm_mut()
            .ok_or_else(|| DriverError::new("no vmm launched"))?;
        vmm.boot(layout, machine).await
    }

    /// Restores the local snapshot into `guard` so that every step that can fail happens
    /// before the guest runs: refuses a snapshot from before the config drive, or without one
    /// ([`identity::check_snapshot`]: the VM needs a reset), or one naming a missing shared disk
    /// ([`shared_disk::check_snapshot`]), deletes a leftover
    /// [`VmLayout::snapshot_consumed`] before any VMM exists, launches a VMM over the config
    /// drive as it is (the restored daemon keeps the identity it loaded at boot; the caller
    /// checked it is not due, [`super::renewal`]), loads the snapshot paused, moves it to the consumed name (synced), and only then resumes the guest, so a
    /// snapshot is never loaded again over a volume a guest wrote. On `Err` the still-armed
    /// guard kills the VMM: before the move the guest never ran and the snapshot is still
    /// restorable; after it (a failed sync or resume) the guest never ran either, the volume
    /// is as hibernated, and only a cold boot is left. The
    /// caller deletes the consumed snapshot once the VMM is registered.
    pub(super) async fn load_snapshot(
        &self,
        guard: &mut OpGuard,
        layout: &VmLayout,
    ) -> Result<(), DriverError> {
        identity::check_snapshot(layout).await?;
        shared_disk::check_snapshot(layout).await?;
        let consumed = layout.snapshot_consumed();
        files::remove(&consumed).await?;
        launcher::launch(&*self.launcher, guard, layout).await?;
        let vmm = guard
            .vmm_mut()
            .ok_or_else(|| DriverError::new("no vmm launched"))?;
        vmm.load_snapshot(layout).await?;
        files::rename(&layout.snapshot_dir(), &consumed)?;
        // From here the snapshot is consumed: a failure leaves only a cold boot.
        let after_consume = |e: DriverError| {
            DriverError::snapshot_unusable(ColdBootReason::AfterConsume, e.message())
        };
        files::sync(vec![layout.root().to_path_buf()])
            .await
            .map_err(after_consume)?;
        vmm.set_paused(false).await.map_err(after_consume)
    }

    /// Cleanup once the guest runs and its VMM is registered: deletes the consumed snapshot
    /// (`snapshot`) and the archive copy (`archived`). Failures are logged, never returned, so
    /// they cannot touch the running VMM; a leftover consumed snapshot is never loaded,
    /// observed or archived, and the next restore deletes it before launching (failing, with
    /// no VMM, while it cannot), and a leftover archive is replaced by the next archive (a
    /// local volume is never older).
    pub(super) async fn tidy(&self, layout: &VmLayout, snapshot: bool, archived: bool) {
        let vm_id = layout.vm_id();
        if snapshot {
            if let Err(e) = files::remove(&layout.snapshot_consumed()).await {
                tracing::warn!(vm_id, error = %e, "deleting the restored snapshot failed");
            }
        }
        if archived {
            if let Err(e) = archive::discard(&self.cfg, vm_id).await {
                tracing::warn!(vm_id, error = %e, "deleting the archive copy failed");
            }
        }
    }
}

/// The `digest` of the image `version` as its manifest records it now
/// ([`layout::image_manifest`]); `None` when there is no manifest or it records no digest (an
/// image built before digests were recorded). A manifest that cannot be read or parsed, or whose
/// digest is not a string, is an error.
pub(super) fn image_digest(
    cfg: &FirecrackerConfig,
    version: &str,
) -> Result<Option<String>, DriverError> {
    let path = layout::image_manifest(cfg, version)?;
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(files::io_err(&path, &e)),
    };
    let manifest: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| DriverError::new(format!("{}: {e}", path.display())))?;
    match manifest.get("digest") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(d)) => Ok(Some(d.clone())),
        Some(_) => Err(DriverError::new(format!(
            "{}: digest is not a string",
            path.display()
        ))),
    }
}

/// Records `user_id` as the VM's owner in [`VmLayout::owner_file`] (temp file, synced, renamed
/// into place, root synced) for the relays to read ([`crate::driver::launcher::bind_relays`]), also after a
/// runtime restart. An id that is not a valid owner id is an error.
async fn record_owner(layout: &VmLayout, user_id: &str) -> Result<(), DriverError> {
    let owner = layout::validate_owner_id(user_id)?;
    let path = layout.owner_file();
    let tmp = path.with_extension("tmp");
    files::write_synced(&tmp, owner.as_bytes()).await?;
    files::rename(&tmp, &path)?;
    files::sync(vec![layout.root().to_path_buf()]).await
}

#[cfg(test)]
mod record_owner_tests {
    use super::super::config::tests::{base_env, parse};
    use super::*;

    #[tokio::test]
    async fn the_owner_is_written_atomically_and_an_invalid_id_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = base_env();
        env.insert("FIRECRACKER_STATE_DIR", dir.path().display().to_string());
        let layout = VmLayout::new(&parse(&env).unwrap(), "01J9ZK3Q4R5S6T7V8W9XYZABCD").unwrap();
        std::fs::create_dir_all(layout.root()).unwrap();

        record_owner(&layout, "user1").await.unwrap();
        record_owner(&layout, "user2").await.unwrap();
        assert_eq!(
            std::fs::read_to_string(layout.owner_file()).unwrap(),
            "user2"
        );
        assert!(!layout.owner_file().with_extension("tmp").exists());
        assert!(record_owner(&layout, "bad id").await.is_err());
        assert_eq!(
            std::fs::read_to_string(layout.owner_file()).unwrap(),
            "user2"
        );
    }
}

#[cfg(test)]
mod image_digest_tests {
    use super::super::config::tests::{base_env, parse};
    use super::*;

    fn cfg(image_dir: &std::path::Path) -> FirecrackerConfig {
        let mut env = base_env();
        env.insert("FIRECRACKER_IMAGE_DIR", image_dir.display().to_string());
        parse(&env).unwrap()
    }

    #[test]
    fn the_digest_is_read_from_the_image_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = cfg(dir.path());
        assert_eq!(image_digest(&cfg, "dev").unwrap(), None, "no manifest");

        std::fs::create_dir(dir.path().join("dev")).unwrap();
        let manifest = dir.path().join("dev/manifest.json");
        std::fs::write(&manifest, r#"{"version":"dev"}"#).unwrap();
        assert_eq!(image_digest(&cfg, "dev").unwrap(), None, "no digest");

        std::fs::write(&manifest, r#"{"version":"dev","digest":"abc"}"#).unwrap();
        assert_eq!(image_digest(&cfg, "dev").unwrap().as_deref(), Some("abc"));

        for bad in ["{", r#"{"digest":1}"#] {
            std::fs::write(&manifest, bad).unwrap();
            assert!(image_digest(&cfg, "dev").is_err(), "{bad}");
        }
    }
}
