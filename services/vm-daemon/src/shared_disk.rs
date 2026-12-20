use std::io;
use std::path::Path;
use std::sync::OnceLock;

use crate::host::{Cmd, Host};
use crate::shared::{run_ok, SHARED_DEFAULT_ACL, SHARED_GROUP, SHARED_MODE};
use crate::sync::SyncConfig;

pub const SHARED_DISK_ENV: &str = "VM_DAEMON_SHARED_DISK";
pub const DISK_LABEL: &str = "magnet-shared";
pub const DISK_FS_TYPE: &str = "ext4";
pub const DISK_MOUNT: &str = "/var/lib/magnet/shared-disk";
pub const DISK_FILES: &str = "/var/lib/magnet/shared-disk/files";
pub const DISK_STATE: &str = "/var/lib/magnet/shared-disk/state";
pub const DISK_CURSOR_PATH: &str = "/var/lib/magnet/shared-disk/state/shared.cursor";
pub const PRIVATE_MODE: &str = "0700";
const ROOT_OWNER: &str = "root:root";
const MOUNTINFO_PATH: &str = "/proc/self/mountinfo";
const MOUNT_POINT_FIELD: usize = 4;
const DEVICE_FIELD: usize = 2;
const ROOT_FIELD: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiskMode {
    Legacy,
    Mounted,
    Unavailable(String),
}

static MODE: OnceLock<DiskMode> = OnceLock::new();

pub fn set_mode(mode: DiskMode) {
    if MODE.set(mode).is_err() {
        tracing::warn!("shared disk mode already set: keeping the first");
    }
}

#[must_use]
pub fn mode() -> &'static DiskMode {
    MODE.get().unwrap_or(&DiskMode::Legacy)
}

pub fn read_mountinfo() -> io::Result<String> {
    std::fs::read_to_string(MOUNTINFO_PATH)
}

pub async fn start(host: &dyn Host) -> DiskMode {
    let device = std::env::var_os(SHARED_DISK_ENV).map(|d| d.to_string_lossy().into_owned());
    let mode = prepare(host, device.as_deref(), read_mountinfo).await;
    set_mode(mode.clone());
    mode
}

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
        if let Err(rm) = run_ok(host, &Cmd::new("rmdir", [DISK_MOUNT])).await {
            tracing::warn!(error = %rm, "shared disk mount point not removed");
        }
    }
    Err(format!("cannot mount the shared disk: {e}"))
}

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

#[must_use]
pub fn is_mounted(mountinfo: &str, mount_point: &str) -> bool {
    mountinfo
        .lines()
        .any(|line| line.split(' ').nth(MOUNT_POINT_FIELD) == Some(mount_point))
}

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

fn fields(line: &str) -> Vec<&str> {
    line.split(' ').collect()
}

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

#[must_use]
pub fn root_ready(root: &Path, mountinfo: impl FnOnce() -> io::Result<String>) -> bool {
    if !root.starts_with(DISK_MOUNT) {
        return true;
    }
    mountinfo().is_ok_and(|table| is_mounted(&table, DISK_MOUNT))
}

#[must_use]
pub fn may_create_state_dir(dir: &Path) -> bool {
    !dir.starts_with(DISK_MOUNT)
}
