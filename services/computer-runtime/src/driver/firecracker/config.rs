use std::path::PathBuf;

use super::size::{self, SizeCaps};
use crate::config::ConfigError;
use crate::driver::config::{binary, issuer, path, relays};
pub(super) use crate::driver::config::{err, num};

pub use crate::driver::config::{
    ca_certificate_pem, ca_certificates_pem, certificates_pem, is_host_port, IssuerCa, RelayTargets,
};

pub const DEFAULT_VCPUS: u8 = 2;
pub const DEFAULT_MEM_MIB: u32 = 2048;
pub const DEFAULT_WORKSPACE_GIB: u32 = 100;
pub const DEFAULT_BOOT_ARGS: &str = "console=ttyS0 reboot=k panic=1 pci=off init=/sbin/init";
pub(super) const MAX_VCPUS: u8 = 32;
const MIN_MEM_MIB: u32 = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Jailer {
    pub bin: PathBuf,
    pub uid: u32,
    pub gid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirecrackerConfig {
    pub firecracker_bin: PathBuf,
    pub jailer: Option<Jailer>,
    pub state_dir: PathBuf,
    pub image_dir: PathBuf,
    pub archive_dir: PathBuf,
    pub vcpus: u8,
    pub mem_mib: u32,
    pub workspace_gib: u32,
    pub shared_gib: u32,
    pub caps: SizeCaps,
    pub network: bool,
    pub boot_args: String,
    pub relays: Box<RelayTargets>,
    pub issuer: Box<IssuerCa>,
    pub grow_timeout_secs: u32,
}

impl FirecrackerConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let get = |k: &str| get(k).filter(|v| !v.is_empty());
        let state_dir = path(&get, "FIRECRACKER_STATE_DIR")?;
        let archive_dir = path(&get, "FIRECRACKER_ARCHIVE_DIR")?;
        if archive_dir.starts_with(&state_dir) {
            return Err(err("FIRECRACKER_ARCHIVE_DIR"));
        }
        let jailer = jailer(&get)?;
        let network = match get("FIRECRACKER_NETWORK").as_deref() {
            None | Some("true") => true,
            Some("false") => false,
            Some(_) => return Err(err("FIRECRACKER_NETWORK")),
        };
        if network && jailer.is_none() {
            return Err(err("FIRECRACKER_JAILER_BIN"));
        }
        let vcpus = num(&get, "FIRECRACKER_VCPUS", DEFAULT_VCPUS)?;
        if !(1..=MAX_VCPUS).contains(&vcpus) {
            return Err(err("FIRECRACKER_VCPUS"));
        }
        let mem_mib = num(&get, "FIRECRACKER_MEM_MIB", DEFAULT_MEM_MIB)?;
        if mem_mib < MIN_MEM_MIB {
            return Err(err("FIRECRACKER_MEM_MIB"));
        }
        let workspace_gib = num(&get, "FIRECRACKER_WORKSPACE_GIB", DEFAULT_WORKSPACE_GIB)?;
        if workspace_gib == 0 {
            return Err(err("FIRECRACKER_WORKSPACE_GIB"));
        }
        let caps = size::caps(&get, (vcpus, mem_mib, workspace_gib))?;
        Ok(Self {
            firecracker_bin: binary(&get, "FIRECRACKER_BIN")?,
            jailer,
            state_dir,
            image_dir: path(&get, "FIRECRACKER_IMAGE_DIR")?,
            archive_dir,
            vcpus,
            mem_mib,
            workspace_gib,
            shared_gib: super::shared_disk::size_gib(&get)?,
            caps,
            network,
            boot_args: get("FIRECRACKER_BOOT_ARGS").unwrap_or_else(|| DEFAULT_BOOT_ARGS.into()),
            relays: Box::new(relays(&get)?),
            issuer: Box::new(issuer(&get)?),
            grow_timeout_secs: u32::try_from(super::grow::GROW_TIMEOUT_SECS).unwrap_or(u32::MAX),
        })
    }

    #[must_use]
    pub fn grow_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_secs(self.grow_timeout_secs.into())
    }

    #[must_use]
    pub fn exec_name(&self) -> &str {
        self.firecracker_bin
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("firecracker")
    }
}

fn jailer(get: &impl Fn(&str) -> Option<String>) -> Result<Option<Jailer>, ConfigError> {
    let id = |key: &str| get(key).map(|v| v.parse::<u32>().map_err(|_| err(key)));
    let uid = id("FIRECRACKER_JAILER_UID").transpose()?;
    let gid = id("FIRECRACKER_JAILER_GID").transpose()?;
    if get("FIRECRACKER_JAILER_BIN").is_none() {
        return match (uid, gid) {
            (None, None) => Ok(None),
            (Some(_), _) => Err(err("FIRECRACKER_JAILER_UID")),
            (None, Some(_)) => Err(err("FIRECRACKER_JAILER_GID")),
        };
    }
    Ok(Some(Jailer {
        bin: binary(get, "FIRECRACKER_JAILER_BIN")?,
        uid: uid.ok_or_else(|| err("FIRECRACKER_JAILER_UID"))?,
        gid: gid.ok_or_else(|| err("FIRECRACKER_JAILER_GID"))?,
    }))
}

#[cfg(test)]
#[path = "config_tests.rs"]
pub(crate) mod tests;
