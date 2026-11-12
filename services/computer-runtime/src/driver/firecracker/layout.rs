//! Where each VM's files live on the host, and how Firecracker sees them.
//!
//! Every VM id and image version is validated here before it becomes a path component.

use std::path::{Path, PathBuf};

use super::config::FirecrackerConfig;
use super::vsock;
use crate::driver::DriverError;

/// Longest accepted VM id (the jailer's `--id` limit).
const MAX_ID_LEN: usize = 64;
/// Longest Unix socket path (`sun_path` is 108 bytes including the NUL).
const MAX_SOCKET_PATH: usize = 107;
/// Extension of a relay socket's path while it is bound and set up, before the rename over the
/// socket path.
const PENDING_EXTENSION: &str = "tmp";

/// Accepts a VM id made of the ULID (Crockford base32, upper case) alphabet, 1 to 64 long.
pub fn validate_vm_id(id: &str) -> Result<&str, DriverError> {
    let ok = !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)));
    if ok {
        Ok(id)
    } else {
        Err(DriverError::new(format!("invalid vm id {id:?}")))
    }
}

/// Accepts an owner (user) id safe to write on the egress proxy's attribution line: non-empty,
/// ASCII letters and digits only (the rule `identity` applies to ids in the guest's env file).
pub fn validate_owner_id(id: &str) -> Result<&str, DriverError> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        Ok(id)
    } else {
        Err(DriverError::new(format!("invalid owner id {id:?}")))
    }
}

/// Accepts an image version usable as one path component: `[A-Za-z0-9._-]`, 1 to 64 long,
/// not starting with a dot.
pub fn validate_image_version(version: &str) -> Result<&str, DriverError> {
    let ok = !version.is_empty()
        && version.len() <= MAX_ID_LEN
        && !version.starts_with('.')
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if ok {
        Ok(version)
    } else {
        Err(DriverError::new(format!(
            "invalid image version {version:?}"
        )))
    }
}

/// The per-VM files: `<state_dir>/<firecracker binary name>/<vm_id>/root/...`, the jailer's
/// chroot root, so paths stay identical across boots and restores.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmLayout {
    vm_id: String,
    root: PathBuf,
    jailed: bool,
}

impl VmLayout {
    /// The layout of `vm_id` under `cfg`.
    pub fn new(cfg: &FirecrackerConfig, vm_id: &str) -> Result<Self, DriverError> {
        let vm_id = validate_vm_id(vm_id)?;
        let root = cfg.state_dir.join(cfg.exec_name()).join(vm_id).join("root");
        let layout = Self {
            vm_id: vm_id.to_string(),
            root,
            jailed: cfg.jailer.is_some(),
        };
        let longest = layout
            .sockets()
            .iter()
            .map(|p| p.as_os_str().len())
            .max()
            .unwrap_or_default();
        if longest > MAX_SOCKET_PATH {
            return Err(DriverError::new(format!(
                "socket path of vm {vm_id} is {longest} bytes, over {MAX_SOCKET_PATH}"
            )));
        }
        Ok(layout)
    }

    /// The validated VM id.
    #[must_use]
    pub fn vm_id(&self) -> &str {
        &self.vm_id
    }

    /// Whether Firecracker runs jailed (chrooted into [`Self::root`]).
    #[must_use]
    pub fn jailed(&self) -> bool {
        self.jailed
    }

    /// `<state_dir>/<firecracker binary name>/<vm_id>`: everything the VM owns on the host.
    #[must_use]
    pub fn vm_dir(&self) -> &Path {
        self.root.parent().unwrap_or(&self.root)
    }

    /// The jailer's chroot root.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Per-boot writable copy of the image rootfs.
    #[must_use]
    pub fn rootfs(&self) -> PathBuf {
        self.root.join("rootfs.ext4")
    }

    /// The digest of the image the [`Self::rootfs`] copy was made from, written once the copy is
    /// complete ([`super::rootfs`]).
    #[must_use]
    pub fn rootfs_image(&self) -> PathBuf {
        self.root.join("rootfs.image")
    }

    /// Per-boot copy of the image kernel, inside the chroot so the jailed VMM can read it.
    #[must_use]
    pub fn kernel(&self) -> PathBuf {
        self.root.join("vmlinux")
    }

    /// The persistent workspace volume.
    #[must_use]
    pub fn workspace(&self) -> PathBuf {
        self.root.join("workspace.ext4")
    }

    /// Identity of the workspace volume.
    #[must_use]
    pub fn volume_id(&self) -> PathBuf {
        self.root.join("volume-id")
    }

    /// The VM owner's user id, recorded at bring-up so the host-side relays can attribute the
    /// VM to its owner after a runtime restart.
    #[must_use]
    pub fn owner_file(&self) -> PathBuf {
        self.root.join("owner")
    }

    /// The read-only config drive (`/dev/vdc`): the guest's mTLS identity, rebuilt on every
    /// cold boot at this stable path and kept as it is by a restore, so a snapshot naming it
    /// restores.
    #[must_use]
    pub fn config_drive(&self) -> PathBuf {
        self.root.join("config.ext4")
    }

    /// The shared disk (`/dev/vdd`), holding the guest's `/shared`: created when missing and kept
    /// by every later cold boot ([`super::shared_disk`]).
    #[must_use]
    pub fn shared_disk(&self) -> PathBuf {
        self.root.join("shared.ext4")
    }

    /// When the identity on the config drive expires: its leaf's notAfter, in seconds since the
    /// Unix epoch ([`super::renewal`]).
    #[must_use]
    pub fn identity_expiry(&self) -> PathBuf {
        self.root.join("identity-expiry")
    }

    /// Where the config drive's files are staged for `mkfs.ext4 -d`; removed once it is built.
    #[must_use]
    pub fn config_staging(&self) -> PathBuf {
        self.root.join("config.d")
    }

    /// Directory holding the snapshot.
    #[must_use]
    pub fn snapshot_dir(&self) -> PathBuf {
        self.root.join("snapshot")
    }

    /// Snapshot VM state file.
    #[must_use]
    pub fn snapshot_vmstate(&self) -> PathBuf {
        self.snapshot_dir().join("vmstate")
    }

    /// Snapshot guest memory file.
    #[must_use]
    pub fn snapshot_mem(&self) -> PathBuf {
        self.snapshot_dir().join("mem")
    }

    /// Where a loaded snapshot is moved until it is deleted: never observed, restored or
    /// archived.
    #[must_use]
    pub fn snapshot_consumed(&self) -> PathBuf {
        self.root.join("snapshot.consumed")
    }

    /// Runtime directory: sockets, pidfile, log.
    #[must_use]
    pub fn run_dir(&self) -> PathBuf {
        self.root.join("run")
    }

    /// Firecracker API socket.
    #[must_use]
    pub fn api_socket(&self) -> PathBuf {
        self.run_dir().join("api.sock")
    }

    /// Host side of the guest vsock device.
    #[must_use]
    pub fn vsock_socket(&self) -> PathBuf {
        self.run_dir().join("vsock.sock")
    }

    /// Where Firecracker connects when the guest connects to the host on vsock `port`:
    /// [`Self::vsock_socket`] followed by `_<port>`.
    #[must_use]
    pub fn relay_socket(&self, port: u32) -> PathBuf {
        let mut path = self.vsock_socket().into_os_string();
        path.push(format!("_{port}"));
        PathBuf::from(path)
    }

    /// Where the relay for `port` is bound and set up before it is renamed over
    /// [`Self::relay_socket`]: that path followed by `.tmp`.
    #[must_use]
    pub fn relay_pending(&self, port: u32) -> PathBuf {
        self.relay_socket(port)
            .with_added_extension(PENDING_EXTENSION)
    }

    /// Every Unix socket path of the VM: the API socket, the vsock socket and, per guest-to-host
    /// port ([`vsock::RELAY_PORTS`], configured or not), the relay socket and its pending path.
    #[must_use]
    pub fn sockets(&self) -> Vec<PathBuf> {
        let mut sockets = vec![self.api_socket(), self.vsock_socket()];
        for port in vsock::RELAY_PORTS {
            sockets.push(self.relay_socket(port));
            sockets.push(self.relay_pending(port));
        }
        sockets
    }

    /// Pid of the running VMM.
    #[must_use]
    pub fn pidfile(&self) -> PathBuf {
        self.run_dir().join("firecracker.pid")
    }

    /// Firecracker's stdout and stderr.
    #[must_use]
    pub fn log(&self) -> PathBuf {
        self.run_dir().join("firecracker.log")
    }

    /// How Firecracker names a host path under [`Self::root`]: chroot-relative when jailed,
    /// unchanged otherwise. A path outside the root is an error.
    pub fn api_path(&self, host: &Path) -> Result<PathBuf, DriverError> {
        let rel = host
            .strip_prefix(&self.root)
            .map_err(|_| DriverError::new(format!("{} is outside the vm root", host.display())))?;
        Ok(if self.jailed {
            Path::new("/").join(rel)
        } else {
            host.to_path_buf()
        })
    }
}

/// Base rootfs of an image: `<image_dir>/<version>/rootfs.ext4`.
pub fn image_rootfs(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(image_dir(cfg, version)?.join("rootfs.ext4"))
}

/// Kernel of an image: `<image_dir>/<version>/vmlinux`.
pub fn image_kernel(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(image_dir(cfg, version)?.join("vmlinux"))
}

/// Manifest of an image, written by `scripts/agent-vm-image.sh`:
/// `<image_dir>/<version>/manifest.json`.
pub fn image_manifest(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(image_dir(cfg, version)?.join("manifest.json"))
}

fn image_dir(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(cfg.image_dir.join(validate_image_version(version)?))
}

/// Cold-storage directory of a VM: `<archive_dir>/<vm_id>/`.
pub fn archive_dir(cfg: &FirecrackerConfig, vm_id: &str) -> Result<PathBuf, DriverError> {
    Ok(cfg.archive_dir.join(validate_vm_id(vm_id)?))
}

#[cfg(test)]
#[path = "layout_tests.rs"]
mod tests;
