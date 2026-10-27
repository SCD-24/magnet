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

fn image_dir(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(cfg.image_dir.join(validate_image_version(version)?))
}

/// Cold-storage directory of a VM: `<archive_dir>/<vm_id>/`.
pub fn archive_dir(cfg: &FirecrackerConfig, vm_id: &str) -> Result<PathBuf, DriverError> {
    Ok(cfg.archive_dir.join(validate_vm_id(vm_id)?))
}

#[cfg(test)]
mod tests {
    use super::super::config::tests::{base_env, parse};
    use super::*;

    const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";

    fn cfg(jailed: bool) -> FirecrackerConfig {
        let mut env = base_env();
        if jailed {
            env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
            env.insert("FIRECRACKER_JAILER_UID", "1000".into());
            env.insert("FIRECRACKER_JAILER_GID", "1000".into());
        }
        parse(&env).unwrap()
    }

    #[test]
    fn vm_ids_are_restricted_to_the_ulid_alphabet() {
        assert!(validate_vm_id(ID).is_ok());
        assert!(validate_vm_id(&"Z".repeat(64)).is_ok());
        for bad in [
            "",
            "../etc",
            "a/b",
            "01j9zk3q4r5s6t7v8w9xyzabcd",
            "01J9ZK3Q4R5S6T7V8W9XYZABCI",
            "01J9 ZK",
            "01J9-ZK",
            "01J9ZK\0",
            &"Z".repeat(65),
        ] {
            assert!(validate_vm_id(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn image_versions_are_single_path_components() {
        for good in ["base-1", "v1.17.0", "img_2"] {
            assert!(validate_image_version(good).is_ok(), "{good:?}");
        }
        for bad in [
            "",
            ".",
            "..",
            ".hidden",
            "a/b",
            "../x",
            "a b",
            &"a".repeat(65),
        ] {
            assert!(validate_image_version(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn unjailed_api_paths_are_host_paths() {
        let layout = VmLayout::new(&cfg(false), ID).unwrap();
        let root = PathBuf::from(format!("/var/lib/magnet/firecracker/{ID}/root"));
        assert_eq!(layout.root(), root);
        assert_eq!(layout.vm_dir(), root.parent().unwrap());
        assert!(!layout.jailed());
        assert_eq!(layout.workspace(), root.join("workspace.ext4"));
        assert_eq!(layout.snapshot_mem(), root.join("snapshot/mem"));
        assert_eq!(layout.api_socket(), root.join("run/api.sock"));
        assert_eq!(layout.pidfile(), root.join("run/firecracker.pid"));
        assert_eq!(
            layout.api_path(&layout.workspace()).unwrap(),
            layout.workspace()
        );
        assert_eq!(
            layout.api_path(&layout.vsock_socket()).unwrap(),
            root.join("run/vsock.sock")
        );
    }

    #[test]
    fn jailed_api_paths_are_chroot_relative() {
        let layout = VmLayout::new(&cfg(true), ID).unwrap();
        assert!(layout.jailed());
        let api = |p: PathBuf| layout.api_path(&p).unwrap();
        assert_eq!(api(layout.workspace()), PathBuf::from("/workspace.ext4"));
        assert_eq!(api(layout.rootfs()), PathBuf::from("/rootfs.ext4"));
        assert_eq!(
            api(layout.snapshot_vmstate()),
            PathBuf::from("/snapshot/vmstate")
        );
        assert_eq!(api(layout.api_socket()), PathBuf::from("/run/api.sock"));
        assert_eq!(api(layout.vsock_socket()), PathBuf::from("/run/vsock.sock"));
        assert_eq!(
            api(layout.relay_socket(4212)),
            PathBuf::from("/run/vsock.sock_4212")
        );
        assert!(layout.api_path(Path::new("/etc/passwd")).is_err());
    }

    #[test]
    fn image_and_archive_paths_validate_their_components() {
        let cfg = cfg(false);
        assert_eq!(
            image_rootfs(&cfg, "base-1").unwrap(),
            PathBuf::from("/opt/fc/images/base-1/rootfs.ext4")
        );
        assert_eq!(
            image_kernel(&cfg, "base-1").unwrap(),
            PathBuf::from("/opt/fc/images/base-1/vmlinux")
        );
        assert!(image_kernel(&cfg, "..").is_err());
        assert_eq!(
            archive_dir(&cfg, ID).unwrap(),
            PathBuf::from(format!("/mnt/cold/{ID}"))
        );
        assert!(archive_dir(&cfg, "../x").is_err());
        assert!(VmLayout::new(&cfg, "../../etc").is_err());
    }

    #[test]
    fn a_state_dir_too_deep_for_unix_sockets_is_refused() {
        let mut cfg = cfg(false);
        cfg.state_dir = PathBuf::from(format!("/{}", "d".repeat(60)));
        assert!(VmLayout::new(&cfg, ID).is_err());
    }

    /// The check covers the pending relay paths, the longest: a relay socket of exactly
    /// `MAX_SOCKET_PATH` bytes is refused (its pending path does not fit); a layout whose
    /// pending path is exactly that long is accepted, and every listed path fits.
    #[test]
    fn the_socket_path_check_covers_the_relay_sockets() {
        let mut cfg = cfg(false);
        let rest = format!("/firecracker/{ID}/root/run/vsock.sock_4241").len();
        cfg.state_dir = PathBuf::from(format!("/{}", "d".repeat(MAX_SOCKET_PATH - rest - 1)));
        let refused = VmLayout::new(&cfg, ID);
        assert!(
            refused.is_err(),
            "a 107-byte relay socket has no room for its pending path"
        );
        cfg.state_dir = PathBuf::from(format!("/{}", "d".repeat(MAX_SOCKET_PATH - rest - 5)));
        let fits = VmLayout::new(&cfg, ID).unwrap();
        assert_eq!(fits.relay_pending(4241).as_os_str().len(), MAX_SOCKET_PATH);
        let sockets = fits.sockets();
        assert_eq!(sockets.len(), 8);
        for port in [4241, 4212, 4243] {
            assert!(sockets.contains(&fits.relay_socket(port)), "{port}");
            assert!(sockets.contains(&fits.relay_pending(port)), "{port}.tmp");
        }
        assert!(sockets
            .iter()
            .all(|s| s.as_os_str().len() <= MAX_SOCKET_PATH));
    }
}
