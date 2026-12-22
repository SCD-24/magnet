use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde_json::{json, Value};

use super::config::{err, num, FirecrackerConfig};
use super::files;
use super::grow;
use super::layout::VmLayout;
use crate::config::ConfigError;
use crate::driver::host_tools::{CheckRun, HostTools};
#[cfg(test)]
use crate::driver::launcher::OpGuard;
use crate::driver::DriverError;

pub const DEFAULT_SHARED_GIB: u32 = 10;
pub const LABEL: &str = "magnet-shared";
pub const DRIVE_ID: &str = "shared";
const SIZE_KEY: &str = "FIRECRACKER_SHARED_GIB";
const STAGED_EXTENSION: &str = "ext4.tmp";
const CORRUPT_EXTENSION: &str = "ext4.corrupt";
const E2FSCK_FAILED_FROM: i32 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedDisk {
    pub len: u64,
}

impl ArchivedDisk {
    pub(super) fn of(path: &Path) -> Result<Self, DriverError> {
        let meta = std::fs::metadata(path).map_err(|e| files::io_err(path, &e))?;
        Ok(Self { len: meta.len() })
    }

    pub(super) fn to_json(&self) -> Value {
        json!({ "len": self.len })
    }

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

pub(super) fn size_gib(get: &impl Fn(&str) -> Option<String>) -> Result<u32, ConfigError> {
    let gib = num(get, SIZE_KEY, DEFAULT_SHARED_GIB)?;
    if gib == 0 {
        return Err(err(SIZE_KEY));
    }
    Ok(gib)
}

fn size_bytes(cfg: &FirecrackerConfig) -> u64 {
    u64::from(cfg.shared_gib) << grow::GIB_SHIFT
}

#[cfg(test)]
pub(super) async fn prepare(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    guard.track_temp(layout.shared_disk().with_extension(STAGED_EXTENSION));
    prepare_tracked(tools, cfg, layout).await
}

pub(super) async fn prepare_tracked(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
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
        create(tools, cfg, layout).await?;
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

async fn create(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
) -> Result<(), DriverError> {
    let disk = layout.shared_disk();
    let tmp = disk.with_extension(STAGED_EXTENSION);
    files::remove(&tmp).await?;
    files::create_labelled_volume(tools, &tmp, size_bytes(cfg), LABEL).await?;
    files::sync(vec![tmp.clone()]).await?;
    files::rename(&tmp, &disk)?;
    files::sync(vec![layout.root().to_path_buf()]).await
}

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
