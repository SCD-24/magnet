//! Host checks run before the Firecracker driver accepts work.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use super::archive;
use super::bringup;
use super::config::FirecrackerConfig;
use super::files;
use super::layout;
use crate::driver::DriverError;

/// The KVM device Firecracker opens.
pub const KVM: &str = "/dev/kvm";

/// Checks that the binaries are executable files, `kvm` opens read-write, the image and
/// archive directories exist and the archive directory holds the cold-tier marker
/// ([`archive::COLD_TIER_MARKER`]), then creates the state directory.
pub fn check(cfg: &FirecrackerConfig, kvm: &Path) -> Result<(), DriverError> {
    executable(&cfg.firecracker_bin)?;
    if let Some(jailer) = &cfg.jailer {
        executable(&jailer.bin)?;
    }
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(kvm)
        .map_err(|e| {
            DriverError::new(format!("{} is not usable read-write: {e}", kvm.display()))
        })?;
    for dir in [&cfg.image_dir, &cfg.archive_dir] {
        if !dir.is_dir() {
            return Err(DriverError::new(format!(
                "{} is not a directory",
                dir.display()
            )));
        }
    }
    archive::cold_tier(cfg)?;
    files::mkdir(&cfg.state_dir)
}

/// The digest of the target image `version` (`VM_IMAGE_VERSION`), which every cold boot uses:
/// an error unless `<image_dir>/<version>/manifest.json` exists, parses, and records a digest,
/// so the runtime refuses to start without it.
pub fn target_image(cfg: &FirecrackerConfig, version: &str) -> Result<String, DriverError> {
    let manifest = layout::image_manifest(cfg, version)?;
    bringup::image_digest(cfg, version)?.ok_or_else(|| {
        DriverError::new(format!(
            "target image {version} (VM_IMAGE_VERSION) is not installed: {} is missing or records no digest",
            manifest.display()
        ))
    })
}

/// Whether image `version` is installed: `<image_dir>/<version>/manifest.json` is a file. A
/// version that is not a valid directory name is not installed.
#[must_use]
pub fn image_installed(cfg: &FirecrackerConfig, version: &str) -> bool {
    layout::image_manifest(cfg, version).is_ok_and(|m| m.is_file())
}

fn executable(bin: &Path) -> Result<(), DriverError> {
    let meta = std::fs::metadata(bin).map_err(|e| files::io_err(bin, &e))?;
    if meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
        Ok(())
    } else {
        Err(DriverError::new(format!(
            "{} is not executable",
            bin.display()
        )))
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::super::config::tests::{base_env, parse};
    use super::*;

    struct Host {
        _dir: tempfile::TempDir,
        cfg: FirecrackerConfig,
        kvm: PathBuf,
    }

    /// Executable binaries, a writable stand-in KVM device, an image dir and an archive dir
    /// holding the cold-tier marker.
    fn host() -> Host {
        let dir = tempfile::tempdir().unwrap();
        let p = |n: &str| dir.path().join(n);
        let mut env = base_env();
        for (key, name) in [
            ("FIRECRACKER_BIN", "firecracker"),
            ("FIRECRACKER_STATE_DIR", "state"),
            ("FIRECRACKER_IMAGE_DIR", "images"),
            ("FIRECRACKER_ARCHIVE_DIR", "cold"),
        ] {
            env.insert(key, p(name).display().to_string());
        }
        std::fs::write(p("firecracker"), b"").unwrap();
        std::fs::set_permissions(p("firecracker"), PermissionsExt::from_mode(0o755)).unwrap();
        std::fs::write(p("kvm"), b"").unwrap();
        std::fs::create_dir(p("images")).unwrap();
        std::fs::create_dir(p("cold")).unwrap();
        std::fs::write(p("cold").join(super::super::archive::COLD_TIER_MARKER), b"").unwrap();
        Host {
            cfg: parse(&env).unwrap(),
            kvm: p("kvm"),
            _dir: dir,
        }
    }

    #[test]
    fn a_ready_host_passes_and_gets_a_state_dir() {
        let h = host();
        check(&h.cfg, &h.kvm).unwrap();
        assert!(h.cfg.state_dir.is_dir());
    }

    #[test]
    fn the_target_image_must_have_a_manifest_with_a_digest() {
        let h = host();
        let err = target_image(&h.cfg, "dev").unwrap_err();
        assert!(err.message().contains("is not installed"), "{err}");

        let dir = h.cfg.image_dir.join("dev");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("manifest.json"), r#"{"version":"dev"}"#).unwrap();
        let err = target_image(&h.cfg, "dev").unwrap_err();
        assert!(err.message().contains("records no digest"), "{err}");

        std::fs::write(dir.join("manifest.json"), "{").unwrap();
        assert!(target_image(&h.cfg, "dev").is_err());

        std::fs::write(dir.join("manifest.json"), r#"{"digest":"abc"}"#).unwrap();
        assert_eq!(target_image(&h.cfg, "dev").unwrap(), "abc");
    }

    #[test]
    fn an_image_is_installed_once_its_manifest_exists() {
        let h = host();
        assert!(!image_installed(&h.cfg, "old"));
        assert!(!image_installed(&h.cfg, "../old"));
        let dir = h.cfg.image_dir.join("old");
        std::fs::create_dir(&dir).unwrap();
        assert!(!image_installed(&h.cfg, "old"));
        std::fs::write(dir.join("manifest.json"), "{}").unwrap();
        assert!(image_installed(&h.cfg, "old"));
    }

    #[test]
    fn each_missing_prerequisite_is_refused() {
        let h = host();
        std::fs::set_permissions(&h.cfg.firecracker_bin, PermissionsExt::from_mode(0o644)).unwrap();
        assert!(check(&h.cfg, &h.kvm)
            .unwrap_err()
            .message()
            .contains("not executable"));

        let h = host();
        let err = check(&h.cfg, &h.kvm.with_file_name("no-kvm")).unwrap_err();
        assert!(err.message().contains("read-write"), "{err}");

        let h = host();
        std::fs::remove_dir_all(&h.cfg.archive_dir).unwrap();
        assert!(check(&h.cfg, &h.kvm)
            .unwrap_err()
            .message()
            .contains("not a directory"));

        let h = host();
        std::fs::remove_file(h.cfg.archive_dir.join(archive::COLD_TIER_MARKER)).unwrap();
        let err = check(&h.cfg, &h.kvm).unwrap_err();
        assert!(err.message().contains("cold tier unavailable"), "{err}");
        assert!(!h.cfg.archive_dir.join(archive::COLD_TIER_MARKER).exists());
        assert!(!h.cfg.state_dir.exists());

        let mut h = host();
        h.cfg.jailer = Some(super::super::config::Jailer {
            bin: h.kvm.with_file_name("no-jailer"),
            uid: 1,
            gid: 1,
        });
        assert!(check(&h.cfg, &h.kvm).is_err());
        assert!(!h.cfg.state_dir.exists());
    }
}
