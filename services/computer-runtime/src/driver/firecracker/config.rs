//! `FIRECRACKER_*` configuration of the Firecracker driver: the launcher's own settings. The
//! launcher-independent part (relay targets, issuer CA, certificate filters, the shared
//! environment readers) lives in [`crate::driver::config`] and is re-exported here.

use std::path::PathBuf;

use super::size::{self, SizeCaps};
use crate::config::ConfigError;
use crate::driver::config::{binary, issuer, path, relays};
pub(super) use crate::driver::config::{err, num};

pub use crate::driver::config::{
    ca_certificate_pem, ca_certificates_pem, certificates_pem, is_host_port, IssuerCa, RelayTargets,
};

/// Guest vCPUs when `FIRECRACKER_VCPUS` is unset.
pub const DEFAULT_VCPUS: u8 = 2;
/// Guest memory in MiB when `FIRECRACKER_MEM_MIB` is unset.
pub const DEFAULT_MEM_MIB: u32 = 2048;
/// Workspace volume size in GiB when `FIRECRACKER_WORKSPACE_GIB` is unset.
pub const DEFAULT_WORKSPACE_GIB: u32 = 100;
/// Kernel command line when `FIRECRACKER_BOOT_ARGS` is unset. No `root=`: Firecracker appends
/// `root=/dev/vda rw` itself for the drive marked `is_root_device` (writable).
pub const DEFAULT_BOOT_ARGS: &str = "console=ttyS0 reboot=k panic=1 pci=off init=/sbin/init";
/// Most guest vCPUs Firecracker accepts.
pub(super) const MAX_VCPUS: u8 = 32;
/// Least guest memory in MiB.
const MIN_MEM_MIB: u32 = 128;

/// The jailer that confines each Firecracker process (chroot, uid/gid, network namespace).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Jailer {
    /// `jailer` binary.
    pub bin: PathBuf,
    /// Uid Firecracker drops to.
    pub uid: u32,
    /// Gid Firecracker drops to.
    pub gid: u32,
}

/// How the Firecracker driver runs VMs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirecrackerConfig {
    /// `firecracker` binary.
    pub firecracker_bin: PathBuf,
    /// The jailer, when Firecracker runs jailed.
    pub jailer: Option<Jailer>,
    /// Per-VM files live under `<state_dir>/<firecracker binary name>/<vm_id>/root`.
    pub state_dir: PathBuf,
    /// Images live under `<image_dir>/<image_version>/`.
    pub image_dir: PathBuf,
    /// Cold storage: archived VMs live under `<archive_dir>/<vm_id>/`.
    pub archive_dir: PathBuf,
    /// Guest vCPUs.
    pub vcpus: u8,
    /// Guest memory in MiB.
    pub mem_mib: u32,
    /// Workspace volume size in GiB.
    pub workspace_gib: u32,
    /// Shared disk size in GiB (`FIRECRACKER_SHARED_GIB`, [`super::shared_disk`]).
    pub shared_gib: u32,
    /// The most an agent's VM may be given.
    pub caps: SizeCaps,
    /// Run each jailed VMM in its own empty network namespace (requires the jailer). The guest
    /// never has a network interface either way.
    pub network: bool,
    /// Kernel command line.
    pub boot_args: String,
    /// Targets of the guest-to-host vsock relays. Boxed to keep this config, and the
    /// `DriverConfig` variant carrying it, small.
    pub relays: Box<RelayTargets>,
    /// The issuer CA for the per-VM leaf certificates. Boxed for the same reason as `relays`.
    pub issuer: Box<IssuerCa>,
    /// Seconds a workspace grow may take: [`super::grow::GROW_TIMEOUT_SECS`] unless the
    /// service's lease is shorter ([`super::grow::grow_budget`], set by `crate::config::Config`).
    /// Whole seconds keep this config, and the `DriverConfig` variant carrying it, small.
    pub grow_timeout_secs: u32,
}

impl FirecrackerConfig {
    /// Reads the configuration from the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// Reads the configuration through `get` (an environment lookup). Empty values count as
    /// unset.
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

    /// How long a workspace grow may take.
    #[must_use]
    pub fn grow_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_secs(self.grow_timeout_secs.into())
    }

    /// File name of the Firecracker binary; the jailer names the chroot directory after it.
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
