use std::path::PathBuf;

use super::config::FirecrackerConfig;
use super::layout::{self, VmLayout};
use super::ImageDriver;
use super::{archive, files, grow, identity, rootfs, shared_disk};
use crate::driver::launcher::{self, Machine, OpGuard};
use crate::driver::{ColdBootReason, DriverError, VmSpec};

impl ImageDriver {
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
        guard.track_temp(layout.workspace().with_extension("ext4.tmp"));
        guard.track_temp(layout.shared_disk().with_extension("ext4.tmp"));
        guard.track_temp(layout.config_staging());
        guard.track_temp(layout.config_drive().with_extension("ext4.tmp"));
        let workspace = async {
            self.ensure_volume(layout, vm).await?;
            self.size_volume(layout, vm).await
        };
        let shared = shared_disk::prepare_tracked(&*self.tools, &self.cfg, layout);
        let image = self.copy_image(layout, vm);
        let config = async {
            identity::write_config_drive_tracked(&*self.tools, &self.cfg, layout, vm).await?;
            record_owner(layout, &vm.user_id).await
        };
        tokio::try_join!(workspace, shared, image, config)?;
        for path in [
            layout.kernel(),
            layout.rootfs(),
            layout.workspace(),
            layout.shared_disk(),
        ] {
            self.launcher.own(&path)?;
        }
        launcher::launch(&*self.launcher, guard, layout).await?;
        self.configure(guard, layout, vm).await
    }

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

    async fn ensure_volume(&self, layout: &VmLayout, vm: &VmSpec) -> Result<(), DriverError> {
        let volume = layout.workspace();
        if !volume.exists() {
            let tmp: PathBuf = volume.with_extension("ext4.tmp");
            files::remove(&tmp).await?;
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
        let after_consume = |e: DriverError| {
            DriverError::snapshot_unusable(ColdBootReason::AfterConsume, e.message())
        };
        files::sync(vec![layout.root().to_path_buf()])
            .await
            .map_err(after_consume)?;
        vmm.set_paused(false).await.map_err(after_consume)
    }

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
