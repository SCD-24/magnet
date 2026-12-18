//! The shared disk: [`VmLayout::shared_disk`], a sparse ext4 labelled [`LABEL`], attached as drive
//! [`DRIVE_ID`] (the fourth drive, guest `/dev/vdd`) and holding the guest's `/shared` with its
//! sync state. Unlike the root disk it is never replaced by a reset, a fresh root or an image
//! change: a cold boot creates it only when it is missing (a first start, the first boot of a VM
//! from before the disk, an archive restored without one), and replaces it only when it fails its
//! check. A snapshot restore never creates or replaces it. Its size is the host's
//! (`FIRECRACKER_SHARED_GIB`), the same for every VM; it only ever grows.

use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde_json::{json, Value};

use super::config::{err, num, FirecrackerConfig};
use super::files;
use super::grow;
use super::layout::VmLayout;
use crate::config::ConfigError;
use crate::driver::host_tools::{CheckRun, HostTools};
use crate::driver::launcher::OpGuard;
use crate::driver::DriverError;

/// Shared disk size in GiB when `FIRECRACKER_SHARED_GIB` is unset: twice the server's 5 GiB
/// `/shared` quota per user.
pub const DEFAULT_SHARED_GIB: u32 = 10;
/// The filesystem label the guest finds the disk by.
pub const LABEL: &str = "magnet-shared";
/// The disk's Firecracker drive id.
pub const DRIVE_ID: &str = "shared";
/// The setting naming the disk's size in GiB.
const SIZE_KEY: &str = "FIRECRACKER_SHARED_GIB";
/// Extension of a new disk while it is built, before the rename into place.
const STAGED_EXTENSION: &str = "ext4.tmp";
/// Extension a disk that failed its check is moved to (replacing an older one).
const CORRUPT_EXTENSION: &str = "ext4.corrupt";
/// From this `e2fsck` exit code up, errors remain; below it the filesystem is clean, or repaired.
const E2FSCK_FAILED_FROM: i32 = 4;

/// The disk's copy in cold storage, as the archive manifest records it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedDisk {
    /// Length in bytes.
    pub len: u64,
}

impl ArchivedDisk {
    /// Records the disk at `path`: its length.
    pub(super) fn of(path: &Path) -> Result<Self, DriverError> {
        let meta = std::fs::metadata(path).map_err(|e| files::io_err(path, &e))?;
        Ok(Self { len: meta.len() })
    }

    /// The manifest value: `{"len": <bytes>}`.
    pub(super) fn to_json(&self) -> Value {
        json!({ "len": self.len })
    }

    /// Parses the manifest's value for the disk ([`Self::to_json`]): absent or `null` is no disk;
    /// a missing or mistyped field is an error.
    pub(super) fn parse(v: Option<&Value>) -> Result<Option<Self>, DriverError> {
        let Some(v) = v.filter(|v| !v.is_null()) else {
            return Ok(None);
        };
        let disk = || -> Option<Self> {
            Some(Self {
                len: v.get("len")?.as_u64()?,
            })
        };
        disk()
            .map(Some)
            .ok_or_else(|| DriverError::new("malformed shared disk entry"))
    }
}

/// `FIRECRACKER_SHARED_GIB`, else [`DEFAULT_SHARED_GIB`]; zero or not a number is a config error.
pub(super) fn size_gib(get: &impl Fn(&str) -> Option<String>) -> Result<u32, ConfigError> {
    let gib = num(get, SIZE_KEY, DEFAULT_SHARED_GIB)?;
    if gib == 0 {
        return Err(err(SIZE_KEY));
    }
    Ok(gib)
}

/// The configured size in bytes.
fn size_bytes(cfg: &FirecrackerConfig) -> u64 {
    u64::from(cfg.shared_gib) << grow::GIB_SHIFT
}

/// Readies the disk for a cold boot: checks an existing one, and when the check fails moves it to
/// `shared.ext4.corrupt` and logs a warning; creates the disk when there is none; then grows it to
/// the configured size, best effort. Replacing a failed disk with an empty one loses nothing that
/// cannot be had back: the sync state lives on the same disk, so the guest's next sync starts from
/// scratch, and the server holds every file of `/shared`.
pub(super) async fn prepare(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    let (disk, vm_id) = (layout.shared_disk(), layout.vm_id());
    if disk.exists() && fails_check(tools, vm_id, &disk).await {
        files::rename(&disk, &disk.with_extension(CORRUPT_EXTENSION))?;
        tracing::warn!(
            vm_id,
            "the shared disk failed its check; replaced by a new one"
        );
    }
    if !disk.exists() {
        create(tools, cfg, layout, guard).await?;
    }
    if grow::grow_volume(tools, &disk, size_bytes(cfg), cfg.grow_timeout())
        .await
        .is_err()
    {
        tracing::warn!(
            vm_id,
            "growing the shared disk failed; booting on it as it is"
        );
    }
    Ok(())
}

/// Builds a new labelled disk at the configured size as `shared.ext4.tmp` (tracked by `guard`),
/// syncs it and renames it into place, then syncs the VM root.
async fn create(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    let disk = layout.shared_disk();
    let tmp = disk.with_extension(STAGED_EXTENSION);
    files::remove(&tmp).await?;
    guard.track_temp(tmp.clone());
    files::create_labelled_volume(tools, &tmp, size_bytes(cfg), LABEL).await?;
    files::sync(vec![tmp.clone()]).await?;
    files::rename(&tmp, &disk)?;
    files::sync(vec![layout.root().to_path_buf()]).await
}

/// Whether `e2fsck -f -p` leaves errors on `disk` (an exit of [`E2FSCK_FAILED_FROM`] or more).
/// An `e2fsck` that cannot run or is killed proves nothing: that is logged, and the disk is kept.
/// The output is discarded, never logged: it names files inside `/shared`.
async fn fails_check(tools: &dyn HostTools, vm_id: &str, disk: &Path) -> bool {
    let run = tools.check_ext4(disk).await;
    if let Ok(CheckRun {
        code: Some(code), ..
    }) = run
    {
        return code >= E2FSCK_FAILED_FROM;
    }
    tracing::warn!(vm_id, "checking the shared disk failed to run; keeping it");
    false
}

/// Refuses to restore a snapshot whose `vmstate` names the shared disk while the disk is missing:
/// its guest has `/shared` mounted from it, and an empty disk would not be the one it mounted, so
/// only a reset brings the VM back. A snapshot from before the disk does not name it and restores
/// with three drives. Firecracker writes each drive's path into `vmstate` verbatim (as
/// [`super::identity::check_snapshot`] relies on for the config drive). Never creates a disk.
pub(super) async fn check_snapshot(layout: &VmLayout) -> Result<(), DriverError> {
    let disk = layout.shared_disk();
    if disk.is_file() {
        return Ok(());
    }
    let path = layout.snapshot_vmstate();
    let drive = layout.api_path(&disk)?;
    let needle = drive.as_os_str().as_bytes();
    let state = tokio::fs::read(&path)
        .await
        .map_err(|e| files::io_err(&path, &e))?;
    if !state.windows(needle.len()).any(|w| w == needle) {
        return Ok(());
    }
    Err(DriverError::snapshot_unusable(
        crate::driver::ColdBootReason::SnapshotRefused,
        format!(
            "restore: the snapshot of vm {} names its shared disk (/dev/vdd), which is missing; reset the vm",
            layout.vm_id()
        ),
    ))
}

#[cfg(test)]
#[path = "shared_disk_tests.rs"]
mod tests;
