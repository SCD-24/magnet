//! The VM size caps (`FIRECRACKER_MAX_*`), and what a cold boot of the given size needs from the
//! host.

use crate::config::ConfigError;
use crate::driver::{DriverError, VmSpec};
use crate::size::{SizeLimits, VmSize, HOST_MEMORY_INSUFFICIENT};

use super::config::{err, num, FirecrackerConfig, MAX_VCPUS};

/// Largest vCPUs an agent may ask for when `FIRECRACKER_MAX_VCPUS` is unset.
pub const DEFAULT_MAX_VCPUS: u8 = 8;
/// Largest memory in MiB an agent may ask for when `FIRECRACKER_MAX_MEM_MIB` is unset.
pub const DEFAULT_MAX_MEM_MIB: u32 = 16_384;
/// Largest workspace in GiB an agent may ask for when `FIRECRACKER_MAX_WORKSPACE_GIB` is unset.
/// The built-in default workspace is as large, so by default an isolated VM cannot be given more
/// than the default until the cap is raised.
pub const DEFAULT_MAX_WORKSPACE_GIB: u32 = 100;
/// Most `FIRECRACKER_MAX_MEM_MIB` may say (1 TiB).
const MEM_MIB_BOUND: u32 = 1 << 20;
/// Most `FIRECRACKER_MAX_WORKSPACE_GIB` may say (16 TiB, as `mkfs.ext4` sets a volume up).
const WORKSPACE_GIB_BOUND: u32 = 1 << 14;
/// KiB per MiB, as `/proc/meminfo` counts in KiB.
const KIB_PER_MIB: u64 = 1024;
/// The host's memory record.
const MEMINFO: &str = "/proc/meminfo";

/// The most an agent may ask for. Unset caps follow the defaults when those are above them, so
/// raising a default alone never makes a config invalid.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizeCaps {
    /// `FIRECRACKER_MAX_VCPUS`, at most [`MAX_VCPUS`].
    pub vcpus: u8,
    /// `FIRECRACKER_MAX_MEM_MIB`.
    pub mem_mib: u32,
    /// `FIRECRACKER_MAX_WORKSPACE_GIB`.
    pub workspace_gib: u32,
}

/// One cap: `key`, else the larger of `fallback` and the configured `least`. Below `least` or above
/// `most` is a config error.
fn cap<T>(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
    (least, fallback, most): (T, T, T),
) -> Result<T, ConfigError>
where
    T: std::str::FromStr + Ord + Copy,
{
    let value = num(get, key, fallback.max(least))?;
    if value < least || value > most {
        return Err(err(key));
    }
    Ok(value)
}

/// Reads the caps, each at least its configured default.
pub(super) fn caps(
    get: &impl Fn(&str) -> Option<String>,
    default: (u8, u32, u32),
) -> Result<SizeCaps, ConfigError> {
    let (vcpus, mem_mib, workspace_gib) = default;
    Ok(SizeCaps {
        vcpus: cap(
            get,
            "FIRECRACKER_MAX_VCPUS",
            (vcpus, DEFAULT_MAX_VCPUS, MAX_VCPUS),
        )?,
        mem_mib: cap(
            get,
            "FIRECRACKER_MAX_MEM_MIB",
            (mem_mib, DEFAULT_MAX_MEM_MIB, MEM_MIB_BOUND.max(mem_mib)),
        )?,
        workspace_gib: cap(
            get,
            "FIRECRACKER_MAX_WORKSPACE_GIB",
            (
                workspace_gib,
                DEFAULT_MAX_WORKSPACE_GIB,
                WORKSPACE_GIB_BOUND.max(workspace_gib),
            ),
        )?,
    })
}

impl FirecrackerConfig {
    /// The default and largest VM size of this deployment.
    #[must_use]
    pub fn size_limits(&self) -> SizeLimits {
        SizeLimits {
            default: VmSize {
                vcpus: u32::from(self.vcpus),
                mem_mib: self.mem_mib,
                workspace_gib: self.workspace_gib,
            },
            max: VmSize {
                vcpus: u32::from(self.caps.vcpus),
                mem_mib: self.caps.mem_mib,
                workspace_gib: self.caps.workspace_gib,
            },
        }
    }

    /// The vCPUs and memory `vm` boots with: its size, else the defaults.
    pub(super) fn machine_of(&self, vm: &VmSpec) -> Result<(u8, u32), DriverError> {
        let size = vm.size.unwrap_or_default();
        let vcpus = match size.vcpus {
            Some(v) => u8::try_from(v).map_err(|_| {
                DriverError::new(format!("vm {}: {v} vcpus is out of range", vm.id))
            })?,
            None => self.vcpus,
        };
        Ok((vcpus, size.mem_mib.unwrap_or(self.mem_mib)))
    }

    /// The bytes `vm`'s new volume starts at, and an existing one at least grows to.
    pub(super) fn volume_bytes(&self, vm: &VmSpec) -> u64 {
        let size = vm.size.unwrap_or_default();
        u64::from(size.workspace_gib.unwrap_or(self.workspace_gib)) << super::grow::GIB_SHIFT
    }
}

/// Refuses a boot that asks for more memory than the host has available now, as `read` reports it
/// in the form of `/proc/meminfo`. A host that cannot say is logged and let through: the check is
/// there to fail clearly, and the VMM still fails on its own.
pub(super) fn check_host_memory(
    requested_mib: u32,
    read: impl FnOnce() -> std::io::Result<String>,
) -> Result<(), DriverError> {
    let reading = read().map(|text| mem_available_kib(&text));
    let Ok(Some(kib)) = reading else {
        tracing::warn!("host memory unreadable; not checked before the boot");
        return Ok(());
    };
    let available = kib / KIB_PER_MIB;
    if u64::from(requested_mib) > available {
        return Err(DriverError::host_memory_insufficient(format!(
            "{HOST_MEMORY_INSUFFICIENT}: {requested_mib} MiB requested, {available} MiB available"
        )));
    }
    Ok(())
}

/// [`check_host_memory`] against this host.
pub(super) fn check_this_host(requested_mib: u32) -> Result<(), DriverError> {
    check_host_memory(requested_mib, || std::fs::read_to_string(MEMINFO))
}

/// `MemAvailable` in KiB from the text of `/proc/meminfo`.
fn mem_available_kib(meminfo: &str) -> Option<u64> {
    let line = meminfo.lines().find(|l| l.starts_with("MemAvailable:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::super::config::tests::{base_env, parse};
    use super::*;
    use crate::driver::DriverErrorKind;

    const MEMINFO_8G: &str = "MemTotal: 16000000 kB\nMemAvailable: 8388608 kB\nCached: 1 kB\n";

    #[test]
    fn caps_default_conservatively_and_follow_a_larger_default() {
        let cfg = parse(&base_env()).unwrap();
        let limits = cfg.size_limits();
        assert_eq!(limits.default.vcpus, u32::from(cfg.vcpus));
        assert_eq!(
            cfg.caps,
            SizeCaps {
                vcpus: DEFAULT_MAX_VCPUS,
                mem_mib: DEFAULT_MAX_MEM_MIB,
                workspace_gib: DEFAULT_MAX_WORKSPACE_GIB,
            }
        );

        let mut env = base_env();
        env.insert("FIRECRACKER_VCPUS", "16".into());
        assert_eq!(parse(&env).unwrap().caps.vcpus, 16);
    }

    #[test]
    fn a_cap_below_its_default_or_above_its_bound_is_a_config_error() {
        for (key, bad) in [
            ("FIRECRACKER_MAX_VCPUS", "1"),
            ("FIRECRACKER_MAX_VCPUS", "33"),
            ("FIRECRACKER_MAX_VCPUS", "x"),
            ("FIRECRACKER_MAX_MEM_MIB", "2047"),
            ("FIRECRACKER_MAX_MEM_MIB", "1048577"),
            ("FIRECRACKER_MAX_WORKSPACE_GIB", "9"),
            ("FIRECRACKER_MAX_WORKSPACE_GIB", "16385"),
        ] {
            let mut env = base_env();
            env.insert(key, bad.into());
            assert_eq!(parse(&env).unwrap_err().0, key, "{key}={bad}");
        }
        let mut env = base_env();
        env.insert("FIRECRACKER_MAX_VCPUS", "32".into());
        env.insert("FIRECRACKER_MAX_MEM_MIB", "2048".into());
        env.insert("FIRECRACKER_WORKSPACE_GIB", "10".into());
        env.insert("FIRECRACKER_MAX_WORKSPACE_GIB", "10".into());
        let caps = parse(&env).unwrap().caps;
        assert_eq!(
            (caps.vcpus, caps.mem_mib, caps.workspace_gib),
            (32, 2048, 10)
        );
    }

    #[test]
    fn more_memory_than_is_available_fails_clearly() {
        assert_eq!(check_host_memory(8192, || Ok(MEMINFO_8G.into())), Ok(()));
        let e = check_host_memory(8193, || Ok(MEMINFO_8G.into())).unwrap_err();
        assert_eq!(e.kind(), DriverErrorKind::HostMemoryInsufficient);
        assert!(e.message().starts_with("host_memory_insufficient: "), "{e}");
    }

    #[test]
    fn a_host_that_cannot_say_does_not_stop_the_boot() {
        assert_eq!(check_host_memory(8193, || Ok("Other: 1 kB".into())), Ok(()));
        let unreadable = || Err(std::io::Error::other("no proc"));
        assert_eq!(check_host_memory(8193, unreadable), Ok(()));
    }
}
