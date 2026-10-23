//! `FIRECRACKER_*` configuration of the Firecracker driver.

use std::path::{Component, PathBuf};

use crate::config::ConfigError;

/// Guest vCPUs when `FIRECRACKER_VCPUS` is unset.
pub const DEFAULT_VCPUS: u8 = 2;
/// Guest memory in MiB when `FIRECRACKER_MEM_MIB` is unset.
pub const DEFAULT_MEM_MIB: u32 = 2048;
/// Workspace volume size in GiB when `FIRECRACKER_WORKSPACE_GIB` is unset.
pub const DEFAULT_WORKSPACE_GIB: u32 = 10;
/// Kernel command line when `FIRECRACKER_BOOT_ARGS` is unset. No `root=`: Firecracker appends
/// `root=/dev/vda rw` itself for the drive marked `is_root_device` (writable).
pub const DEFAULT_BOOT_ARGS: &str = "console=ttyS0 reboot=k panic=1 pci=off init=/sbin/init";
/// Most guest vCPUs Firecracker accepts.
const MAX_VCPUS: u8 = 32;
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
    /// Give each VM a network namespace with a tap device (requires the jailer).
    pub network: bool,
    /// Kernel command line.
    pub boot_args: String,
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
        Ok(Self {
            firecracker_bin: binary(&get, "FIRECRACKER_BIN")?,
            jailer,
            state_dir,
            image_dir: path(&get, "FIRECRACKER_IMAGE_DIR")?,
            archive_dir,
            vcpus,
            mem_mib,
            workspace_gib,
            network,
            boot_args: get("FIRECRACKER_BOOT_ARGS").unwrap_or_else(|| DEFAULT_BOOT_ARGS.into()),
        })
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

fn err(key: &str) -> ConfigError {
    ConfigError(key.to_string())
}

/// A required absolute path without `.`/`..` components, so prefix checks are sound.
fn path(get: &impl Fn(&str) -> Option<String>, key: &str) -> Result<PathBuf, ConfigError> {
    let p = PathBuf::from(get(key).ok_or_else(|| err(key))?);
    let normal = p
        .components()
        .all(|c| matches!(c, Component::RootDir | Component::Normal(_)));
    if p.is_absolute() && normal {
        Ok(p)
    } else {
        Err(err(key))
    }
}

/// A binary path: [`path`] with a UTF-8 file name.
fn binary(get: &impl Fn(&str) -> Option<String>, key: &str) -> Result<PathBuf, ConfigError> {
    let p = path(get, key)?;
    match p.file_name().and_then(|n| n.to_str()) {
        Some(_) => Ok(p),
        None => Err(err(key)),
    }
}

fn num<T: std::str::FromStr>(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
    default: T,
) -> Result<T, ConfigError> {
    get(key).map_or(Ok(default), |v| v.parse().map_err(|_| err(key)))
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
pub(crate) mod tests {
    use std::collections::HashMap;

    use super::*;

    /// A complete, valid unjailed environment without networking.
    pub(crate) fn base_env() -> HashMap<&'static str, String> {
        HashMap::from([
            ("FIRECRACKER_BIN", "/opt/fc/bin/firecracker".into()),
            ("FIRECRACKER_STATE_DIR", "/var/lib/magnet".into()),
            ("FIRECRACKER_IMAGE_DIR", "/opt/fc/images".into()),
            ("FIRECRACKER_ARCHIVE_DIR", "/mnt/cold".into()),
            ("FIRECRACKER_NETWORK", "false".into()),
        ])
    }

    pub(crate) fn parse(env: &HashMap<&str, String>) -> Result<FirecrackerConfig, ConfigError> {
        FirecrackerConfig::from_lookup(|k| env.get(k).cloned())
    }

    fn jailed_env() -> HashMap<&'static str, String> {
        let mut env = base_env();
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", "1234".into());
        env.insert("FIRECRACKER_JAILER_GID", "1235".into());
        env.remove("FIRECRACKER_NETWORK");
        env
    }

    #[test]
    fn defaults_apply_to_a_minimal_environment() {
        let cfg = parse(&base_env()).unwrap();
        assert_eq!(cfg.vcpus, 2);
        assert_eq!(cfg.mem_mib, 2048);
        assert_eq!(cfg.workspace_gib, 10);
        assert!(!cfg.network);
        assert_eq!(cfg.jailer, None);
        assert_eq!(cfg.boot_args, DEFAULT_BOOT_ARGS);
        assert!(!cfg.boot_args.contains("root="));
        assert_eq!(cfg.exec_name(), "firecracker");
    }

    #[test]
    fn a_jailed_environment_enables_the_network_by_default() {
        let cfg = parse(&jailed_env()).unwrap();
        assert!(cfg.network);
        let jailer = cfg.jailer.unwrap();
        assert_eq!((jailer.uid, jailer.gid), (1234, 1235));
        assert_eq!(jailer.bin, PathBuf::from("/opt/fc/bin/jailer"));
    }

    #[test]
    fn invalid_environments_name_the_offending_key() {
        let cases: &[(&str, Option<&str>, &str)] = &[
            ("FIRECRACKER_BIN", None, "FIRECRACKER_BIN"),
            ("FIRECRACKER_STATE_DIR", None, "FIRECRACKER_STATE_DIR"),
            ("FIRECRACKER_IMAGE_DIR", None, "FIRECRACKER_IMAGE_DIR"),
            ("FIRECRACKER_ARCHIVE_DIR", None, "FIRECRACKER_ARCHIVE_DIR"),
            (
                "FIRECRACKER_BIN",
                Some("bin/firecracker"),
                "FIRECRACKER_BIN",
            ),
            (
                "FIRECRACKER_STATE_DIR",
                Some("state"),
                "FIRECRACKER_STATE_DIR",
            ),
            (
                "FIRECRACKER_IMAGE_DIR",
                Some("/opt/../etc"),
                "FIRECRACKER_IMAGE_DIR",
            ),
            (
                "FIRECRACKER_ARCHIVE_DIR",
                Some("/var/lib/magnet"),
                "FIRECRACKER_ARCHIVE_DIR",
            ),
            (
                "FIRECRACKER_ARCHIVE_DIR",
                Some("/var/lib/magnet/cold"),
                "FIRECRACKER_ARCHIVE_DIR",
            ),
            ("FIRECRACKER_VCPUS", Some("0"), "FIRECRACKER_VCPUS"),
            ("FIRECRACKER_VCPUS", Some("33"), "FIRECRACKER_VCPUS"),
            ("FIRECRACKER_VCPUS", Some("two"), "FIRECRACKER_VCPUS"),
            ("FIRECRACKER_MEM_MIB", Some("127"), "FIRECRACKER_MEM_MIB"),
            (
                "FIRECRACKER_WORKSPACE_GIB",
                Some("0"),
                "FIRECRACKER_WORKSPACE_GIB",
            ),
            ("FIRECRACKER_NETWORK", Some("yes"), "FIRECRACKER_NETWORK"),
            (
                "FIRECRACKER_NETWORK",
                Some("true"),
                "FIRECRACKER_JAILER_BIN",
            ),
            (
                "FIRECRACKER_JAILER_UID",
                Some("1000"),
                "FIRECRACKER_JAILER_UID",
            ),
            (
                "FIRECRACKER_JAILER_GID",
                Some("1000"),
                "FIRECRACKER_JAILER_GID",
            ),
        ];
        for &(key, value, want) in cases {
            let mut env = base_env();
            match value {
                Some(v) => env.insert(key, v.into()),
                None => env.remove(key),
            };
            let got = parse(&env).expect_err(&format!("{key}={value:?} must be rejected"));
            assert_eq!(got.0, want, "{key}={value:?}");
        }
    }

    #[test]
    fn the_jailer_needs_both_ids_as_numbers() {
        for (key, value) in [
            ("FIRECRACKER_JAILER_UID", None),
            ("FIRECRACKER_JAILER_GID", None),
            ("FIRECRACKER_JAILER_UID", Some("-1")),
            ("FIRECRACKER_JAILER_GID", Some("root")),
        ] {
            let mut env = jailed_env();
            match value {
                Some(v) => env.insert(key, String::from(v)),
                None => env.remove(key),
            };
            assert_eq!(parse(&env).unwrap_err().0, key, "{key}={value:?}");
        }
        let mut env = jailed_env();
        env.insert("FIRECRACKER_JAILER_BIN", "jailer".into());
        assert_eq!(parse(&env).unwrap_err().0, "FIRECRACKER_JAILER_BIN");
    }

    #[test]
    fn explicit_values_override_the_defaults() {
        let mut env = base_env();
        env.insert("FIRECRACKER_VCPUS", "32".into());
        env.insert("FIRECRACKER_MEM_MIB", "128".into());
        env.insert("FIRECRACKER_WORKSPACE_GIB", "1".into());
        env.insert("FIRECRACKER_BOOT_ARGS", "console=ttyS0".into());
        env.insert("FIRECRACKER_ARCHIVE_DIR", "/var/lib/magnet-cold".into());
        let cfg = parse(&env).unwrap();
        assert_eq!((cfg.vcpus, cfg.mem_mib, cfg.workspace_gib), (32, 128, 1));
        assert_eq!(cfg.boot_args, "console=ttyS0");
        assert!(!cfg.archive_dir.starts_with(&cfg.state_dir));
    }
}
