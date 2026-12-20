use std::path::{Path, PathBuf};

use super::config::FirecrackerConfig;
use super::vsock;
pub use crate::driver::layout::{validate_image_version, validate_owner_id, validate_vm_id};
use crate::driver::DriverError;

const MAX_SOCKET_PATH: usize = 107;
const PENDING_EXTENSION: &str = "tmp";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmLayout {
    vm_id: String,
    root: PathBuf,
    jailed: bool,
}

impl VmLayout {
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

    #[must_use]
    pub fn vm_id(&self) -> &str {
        &self.vm_id
    }

    #[must_use]
    pub fn jailed(&self) -> bool {
        self.jailed
    }

    #[must_use]
    pub fn vm_dir(&self) -> &Path {
        self.root.parent().unwrap_or(&self.root)
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    #[must_use]
    pub fn rootfs(&self) -> PathBuf {
        self.root.join("rootfs.ext4")
    }

    #[must_use]
    pub fn rootfs_image(&self) -> PathBuf {
        self.root.join("rootfs.image")
    }

    #[must_use]
    pub fn kernel(&self) -> PathBuf {
        self.root.join("vmlinux")
    }

    #[must_use]
    pub fn workspace(&self) -> PathBuf {
        self.root.join("workspace.ext4")
    }

    #[must_use]
    pub fn volume_id(&self) -> PathBuf {
        self.root.join("volume-id")
    }

    #[must_use]
    pub fn owner_file(&self) -> PathBuf {
        self.root.join("owner")
    }

    #[must_use]
    pub fn config_drive(&self) -> PathBuf {
        self.root.join("config.ext4")
    }

    #[must_use]
    pub fn shared_disk(&self) -> PathBuf {
        self.root.join("shared.ext4")
    }

    #[must_use]
    pub fn identity_expiry(&self) -> PathBuf {
        self.root.join("identity-expiry")
    }

    #[must_use]
    pub fn config_staging(&self) -> PathBuf {
        self.root.join("config.d")
    }

    #[must_use]
    pub fn snapshot_dir(&self) -> PathBuf {
        self.root.join("snapshot")
    }

    #[must_use]
    pub fn snapshot_vmstate(&self) -> PathBuf {
        self.snapshot_dir().join("vmstate")
    }

    #[must_use]
    pub fn snapshot_mem(&self) -> PathBuf {
        self.snapshot_dir().join("mem")
    }

    #[must_use]
    pub fn snapshot_consumed(&self) -> PathBuf {
        self.root.join("snapshot.consumed")
    }

    #[must_use]
    pub fn run_dir(&self) -> PathBuf {
        self.root.join("run")
    }

    #[must_use]
    pub fn api_socket(&self) -> PathBuf {
        self.run_dir().join("api.sock")
    }

    #[must_use]
    pub fn vsock_socket(&self) -> PathBuf {
        self.run_dir().join("vsock.sock")
    }

    #[must_use]
    pub fn relay_socket(&self, port: u32) -> PathBuf {
        let mut path = self.vsock_socket().into_os_string();
        path.push(format!("_{port}"));
        PathBuf::from(path)
    }

    #[must_use]
    pub fn relay_pending(&self, port: u32) -> PathBuf {
        self.relay_socket(port)
            .with_added_extension(PENDING_EXTENSION)
    }

    #[must_use]
    pub fn sockets(&self) -> Vec<PathBuf> {
        let mut sockets = vec![self.api_socket(), self.vsock_socket()];
        for port in vsock::RELAY_PORTS {
            sockets.push(self.relay_socket(port));
            sockets.push(self.relay_pending(port));
        }
        sockets
    }

    #[must_use]
    pub fn pidfile(&self) -> PathBuf {
        self.run_dir().join("firecracker.pid")
    }

    #[must_use]
    pub fn log(&self) -> PathBuf {
        self.run_dir().join("firecracker.log")
    }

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

pub fn image_rootfs(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(image_dir(cfg, version)?.join("rootfs.ext4"))
}

pub fn image_kernel(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(image_dir(cfg, version)?.join("vmlinux"))
}

pub fn image_manifest(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(image_dir(cfg, version)?.join("manifest.json"))
}

fn image_dir(cfg: &FirecrackerConfig, version: &str) -> Result<PathBuf, DriverError> {
    Ok(cfg.image_dir.join(validate_image_version(version)?))
}

pub fn archive_dir(cfg: &FirecrackerConfig, vm_id: &str) -> Result<PathBuf, DriverError> {
    Ok(cfg.archive_dir.join(validate_vm_id(vm_id)?))
}

#[cfg(test)]
#[path = "layout_tests.rs"]
mod tests;
