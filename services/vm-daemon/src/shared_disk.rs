//! The shared disk: a drive of its own that holds the `/shared` files and the sync's state, so
//! they outlive a replaced system disk and always live and die together.
//!
//! Disk mode is on only when [`SHARED_DISK_ENV`] names a device. Unset is legacy mode: the files
//! stay in `/shared` and the state in `/var/lib/magnet`, exactly as before. In disk mode the
//! daemon, at start and before the sync, checks that the device exists and carries the label
//! [`DISK_LABEL`], mounts it at [`DISK_MOUNT`] (`root:root`, `0700`) unless it is already mounted
//! there, and makes sure it holds [`DISK_FILES`] (`root:shared`, `2770`, default ACL `g::rwX`, as
//! `/shared` has) and [`DISK_STATE`] (`root:root`, `0700`). The sync then runs on those.
//!
//! Fail closed: when the disk cannot be verified and mounted the mode is
//! [`DiskMode::Unavailable`]; the sync never starts and nothing is created on the system disk.

use std::io;
use std::path::Path;
use std::sync::OnceLock;

use crate::host::{Cmd, Host};
use crate::shared::{run_ok, SHARED_DEFAULT_ACL, SHARED_GROUP, SHARED_MODE};
use crate::sync::SyncConfig;

/// Environment variable naming the shared disk's device (e.g. `/dev/vdd`); unset is legacy mode.
pub const SHARED_DISK_ENV: &str = "VM_DAEMON_SHARED_DISK";
/// Filesystem label the shared disk must carry.
pub const DISK_LABEL: &str = "magnet-shared";
/// Filesystem type the shared disk is mounted as.
pub const DISK_FS_TYPE: &str = "ext4";
/// Where the daemon mounts the shared disk.
pub const DISK_MOUNT: &str = "/var/lib/magnet/shared-disk";
/// The synced files on the shared disk (the sync root in disk mode).
pub const DISK_FILES: &str = "/var/lib/magnet/shared-disk/files";
/// The sync's state directory on the shared disk.
pub const DISK_STATE: &str = "/var/lib/magnet/shared-disk/state";
/// Default pull cursor in disk mode; the rest of the state lives beside it.
pub const DISK_CURSOR_PATH: &str = "/var/lib/magnet/shared-disk/state/shared.cursor";
/// Mode of the mount point and of the state directory: `rwx------`.
pub const PRIVATE_MODE: &str = "0700";
/// Owner of the mount point and of the state directory.
const ROOT_OWNER: &str = "root:root";
/// The kernel's mount table of this process.
const MOUNTINFO_PATH: &str = "/proc/self/mountinfo";
/// Field of a mountinfo line holding the mount point (0-based).
const MOUNT_POINT_FIELD: usize = 4;
/// Field of a mountinfo line holding the device's `major:minor` (0-based).
const DEVICE_FIELD: usize = 2;
/// Field of a mountinfo line holding the mounted directory within its filesystem (0-based).
const ROOT_FIELD: usize = 3;

/// Where the `/shared` files and the sync's state live, as decided at daemon start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiskMode {
    /// No shared disk configured: `/shared` and `/var/lib/magnet`, as before.
    Legacy,
    /// The shared disk is verified and mounted at [`DISK_MOUNT`], with files and state on it.
    Mounted,
    /// A shared disk is configured but could not be verified or mounted (the reason): the sync
    /// stays off and nothing may stand in for the disk on the system disk.
    Unavailable(String),
}

/// The mode decided at daemon start, for code that runs later (desktop provisioning).
static MODE: OnceLock<DiskMode> = OnceLock::new();

/// Records the mode decided at start; a second call is ignored (the first decision stands).
pub fn set_mode(mode: DiskMode) {
    if MODE.set(mode).is_err() {
        tracing::warn!("shared disk mode already set: keeping the first");
    }
}

/// The mode decided at start; [`DiskMode::Legacy`] when none was recorded.
#[must_use]
pub fn mode() -> &'static DiskMode {
    MODE.get().unwrap_or(&DiskMode::Legacy)
}

/// Reads the kernel's mount table of this process.
///
/// # Errors
/// When `/proc/self/mountinfo` cannot be read.
pub fn read_mountinfo() -> io::Result<String> {
    std::fs::read_to_string(MOUNTINFO_PATH)
}

/// Decides the mode from the process environment and the real mount table, prepares the disk
/// through `host`, records the mode ([`set_mode`]) and returns it. Call once, before the sync.
pub async fn start(host: &dyn Host) -> DiskMode {
    let device = std::env::var_os(SHARED_DISK_ENV).map(|d| d.to_string_lossy().into_owned());
    let mode = prepare(host, device.as_deref(), read_mountinfo).await;
    set_mode(mode.clone());
    mode
}

/// The mode for `device` (`None`: legacy): verifies, mounts (unless `mountinfo` shows it
/// mounted) and lays out the disk, logging the outcome. Idempotent across daemon restarts.
pub async fn prepare(
    host: &dyn Host,
    device: Option<&str>,
    mountinfo: impl FnOnce() -> io::Result<String>,
) -> DiskMode {
    let Some(device) = device else {
        tracing::info!("{SHARED_DISK_ENV} not set: /shared stays on the system disk (legacy mode)");
        return DiskMode::Legacy;
    };
    match mount_and_lay_out(host, device, mountinfo).await {
        Ok(()) => {
            tracing::info!(
                mount = DISK_MOUNT,
                "shared disk mounted: /shared sync uses it"
            );
            DiskMode::Mounted
        }
        Err(e) => {
            tracing::error!(error = %e, "shared disk not verified: /shared sync disabled");
            DiskMode::Unavailable(e)
        }
    }
}

/// Verifies `device`, mounts it unless already mounted, and makes its directories.
async fn mount_and_lay_out(
    host: &dyn Host,
    device: &str,
    mountinfo: impl FnOnce() -> io::Result<String>,
) -> Result<(), String> {
    verify(host, device).await?;
    let table = mountinfo().map_err(|e| format!("cannot read {MOUNTINFO_PATH}: {e}"))?;
    if !is_mounted(&table, DISK_MOUNT) {
        mount(host, device).await?;
    }
    lay_out(host).await.map_err(|e| e.to_string())
}

/// Checks that `device` exists and carries [`DISK_LABEL`]; runs nothing for a missing device.
async fn verify(host: &dyn Host, device: &str) -> Result<(), String> {
    if !host.exists(device) {
        return Err(format!("shared disk device {device} does not exist"));
    }
    let probe = Cmd::new("blkid", ["-s", "LABEL", "-o", "value", device]);
    let out = host.run(&probe).await.map_err(|e| e.to_string())?;
    let label = out.stdout.trim();
    if out.ok() && label == DISK_LABEL {
        Ok(())
    } else {
        Err(format!(
            "shared disk {device} has label {label:?} (blkid status {}), not {DISK_LABEL:?}",
            out.status
        ))
    }
}

/// Mounts `device` at [`DISK_MOUNT`]; a mount point made here is removed again when it fails.
async fn mount(host: &dyn Host, device: &str) -> Result<(), String> {
    let made = !host.exists(DISK_MOUNT);
    if made {
        let mkdir = Cmd::new("mkdir", ["-p", "-m", PRIVATE_MODE, DISK_MOUNT]);
        run_ok(host, &mkdir).await.map_err(|e| e.to_string())?;
    }
    let cmd = Cmd::new("mount", ["-t", DISK_FS_TYPE, device, DISK_MOUNT]);
    let Err(e) = run_ok(host, &cmd).await else {
        return Ok(());
    };
    if made {
        // Best effort: an empty directory left behind holds nothing, but should not linger.
        if let Err(rm) = run_ok(host, &Cmd::new("rmdir", [DISK_MOUNT])).await {
            tracing::warn!(error = %rm, "shared disk mount point not removed");
        }
    }
    Err(format!("cannot mount the shared disk: {e}"))
}

/// Locks down the mounted disk's root and makes `files` and `state` with their owner and mode.
async fn lay_out(host: &dyn Host) -> Result<(), crate::error::DesktopError> {
    let shared_owner = format!("root:{SHARED_GROUP}");
    for cmd in [
        Cmd::new("chown", [ROOT_OWNER, DISK_MOUNT]),
        Cmd::new("chmod", [PRIVATE_MODE, DISK_MOUNT]),
        Cmd::new("groupadd", ["--force", SHARED_GROUP]),
        Cmd::new("mkdir", ["-p", DISK_FILES]),
        Cmd::new("chown", [shared_owner.as_str(), DISK_FILES]),
        Cmd::new("chmod", [SHARED_MODE, DISK_FILES]),
        Cmd::new("setfacl", ["-d", "-m", SHARED_DEFAULT_ACL, DISK_FILES]),
        Cmd::new("mkdir", ["-p", DISK_STATE]),
        Cmd::new("chown", [ROOT_OWNER, DISK_STATE]),
        Cmd::new("chmod", [PRIVATE_MODE, DISK_STATE]),
    ] {
        run_ok(host, &cmd).await?;
    }
    Ok(())
}

/// Whether the mount table `mountinfo` (the format of `/proc/self/mountinfo`) has a mount at
/// exactly `mount_point`.
#[must_use]
pub fn is_mounted(mountinfo: &str, mount_point: &str) -> bool {
    mountinfo
        .lines()
        .any(|line| line.split(' ').nth(MOUNT_POINT_FIELD) == Some(mount_point))
}

/// Whether the mount table `mountinfo` has [`DISK_FILES`] bound at `mount_point`: a mount there
/// of the device mounted at [`DISK_MOUNT`] whose root is the files directory on that disk.
#[must_use]
pub fn is_files_bound(mountinfo: &str, mount_point: &str) -> bool {
    let disk_device = mountinfo.lines().map(fields).find_map(|f| {
        (f.get(MOUNT_POINT_FIELD) == Some(&DISK_MOUNT)).then(|| f.get(DEVICE_FIELD).copied())
    });
    let Some(Some(device)) = disk_device else {
        return false;
    };
    let files_root = DISK_FILES.strip_prefix(DISK_MOUNT);
    mountinfo.lines().map(fields).any(|f| {
        f.get(MOUNT_POINT_FIELD) == Some(&mount_point)
            && f.get(DEVICE_FIELD) == Some(&device)
            && f.get(ROOT_FIELD).copied() == files_root
    })
}

/// The space-separated fields of one mountinfo line.
fn fields(line: &str) -> Vec<&str> {
    line.split(' ').collect()
}

/// Places the sync for `mode`: on the disk when mounted (the state path only when
/// `cursor_overridden` is false, as `VM_DAEMON_SYNC_CURSOR` wins), unchanged in legacy mode.
///
/// # Errors
/// The reason, when the disk is unavailable: the sync must not start.
pub fn place_sync(
    cfg: &mut SyncConfig,
    mode: &DiskMode,
    cursor_overridden: bool,
) -> Result<(), String> {
    match mode {
        DiskMode::Legacy => Ok(()),
        DiskMode::Mounted => {
            cfg.root = DISK_FILES.into();
            if !cursor_overridden {
                cfg.cursor_path = DISK_CURSOR_PATH.into();
            }
            Ok(())
        }
        DiskMode::Unavailable(why) => Err(format!("shared disk unavailable: {why}")),
    }
}

/// Whether the sync may start on `root`: always for a root off the disk, and for one on it only
/// while `mountinfo` shows the disk mounted (an unreadable table is not mounted).
#[must_use]
pub fn root_ready(root: &Path, mountinfo: impl FnOnce() -> io::Result<String>) -> bool {
    if !root.starts_with(DISK_MOUNT) {
        return true;
    }
    mountinfo().is_ok_and(|table| is_mounted(&table, DISK_MOUNT))
}

/// Whether a state write may create the directory `dir`: never on the disk, whose directories
/// only [`prepare`] makes, so a write while the disk is gone fails instead of landing on the
/// system disk.
#[must_use]
pub fn may_create_state_dir(dir: &Path) -> bool {
    !dir.starts_with(DISK_MOUNT)
}
