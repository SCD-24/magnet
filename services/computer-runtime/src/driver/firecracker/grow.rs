//! Growing a workspace volume, offline, in a cold boot: `e2fsck -f -p`, extend the file, then
//! `resize2fs` fills it. A crash between steps leaves a file larger than its filesystem, which the
//! next boot finishes. The file is never made smaller.

use std::path::Path;
use std::time::Duration;

use super::files;
use crate::driver::host_tools::HostTools;
use crate::driver::DriverError;
use crate::size::WORKSPACE_GROW_FAILED;

/// Seconds a grow may take at most; well inside the lease's limit on the boot it is part of at the
/// default lease (`lifecycle::lease`, checked there at compile time).
pub const GROW_TIMEOUT_SECS: u64 = 240;
/// How long a grow may take at most.
pub const GROW_TIMEOUT: Duration = Duration::from_secs(GROW_TIMEOUT_SECS);
/// Seconds of a boot's deadline kept for its steps besides the grow and the daemon's `ready`:
/// stopping the old VMM, copying kernel and rootfs, the config drive, launching and configuring.
pub const GROW_RESERVE_SECS: u64 = 30;
/// Bytes per GiB as a shift.
pub(super) const GIB_SHIFT: u32 = 30;
/// A filesystem this close to the end of its file counts as filling it: `mkfs` and `resize2fs` may
/// leave off a last block group too small to hold its own metadata (128 MiB at 4 KiB blocks), and a
/// crashed grow always leaves at least 1 GiB.
const FILLS_FILE_SLACK_BYTES: u64 = 128 << 20;
/// From this `e2fsck` exit code up, errors remain or the check itself failed; below it the
/// filesystem is clean, or was repaired (bits 1 and 2).
const E2FSCK_FAILED_FROM: i32 = 4;

/// Where the ext4 superblock starts.
const SUPERBLOCK_OFFSET: u64 = 1024;
/// As much of the superblock as [`filesystem_bytes`] reads.
const SUPERBLOCK_READ: usize = 344;
/// `s_blocks_count_lo`.
const BLOCKS_LO: usize = 0x04;
/// `s_log_block_size`.
const LOG_BLOCK_SIZE: usize = 0x18;
/// `s_magic`.
const MAGIC: usize = 0x38;
/// The value of `s_magic` in an ext filesystem.
const EXT_MAGIC: u16 = 0xEF53;
/// `s_feature_incompat`.
const FEATURE_INCOMPAT: usize = 0x60;
/// The feature bit that makes `s_blocks_count_hi` meaningful.
const FEATURE_64BIT: u32 = 0x80;
/// `s_blocks_count_hi`.
const BLOCKS_HI: usize = 0x150;
/// The block size is 1 KiB shifted by `s_log_block_size`.
const BASE_BLOCK_SHIFT: u32 = 10;

fn grow_failed(path: &Path, why: impl std::fmt::Display) -> DriverError {
    DriverError::workspace_grow_failed(format!(
        "{WORKSPACE_GROW_FAILED}: {}: {why}",
        path.display()
    ))
}

fn u32_at(block: &[u8], at: usize) -> Option<u32> {
    let bytes = block.get(at..at + 4)?;
    Some(u32::from_le_bytes(bytes.try_into().ok()?))
}

/// The size of the filesystem in the file at `path`, from its superblock; `None` when it holds no
/// ext filesystem.
pub(super) fn filesystem_bytes(path: &Path) -> Result<Option<u64>, DriverError> {
    use std::io::{Read, Seek, SeekFrom};
    let open = std::fs::File::open(path);
    let mut file = open.map_err(|e| files::io_err(path, &e))?;
    let mut block = vec![0u8; SUPERBLOCK_READ];
    file.seek(SeekFrom::Start(SUPERBLOCK_OFFSET))
        .map_err(|e| files::io_err(path, &e))?;
    if file.read_exact(&mut block).is_err() {
        return Ok(None);
    }
    Ok(parse_superblock(&block))
}

fn parse_superblock(block: &[u8]) -> Option<u64> {
    let magic = block.get(MAGIC..MAGIC + 2)?;
    if u16::from_le_bytes(magic.try_into().ok()?) != EXT_MAGIC {
        return None;
    }
    let wide = u32_at(block, FEATURE_INCOMPAT)? & FEATURE_64BIT != 0;
    let high = if wide { u32_at(block, BLOCKS_HI)? } else { 0 };
    let blocks = u64::from(high) << 32 | u64::from(u32_at(block, BLOCKS_LO)?);
    let shift = BASE_BLOCK_SHIFT.checked_add(u32_at(block, LOG_BLOCK_SIZE)?)?;
    blocks.checked_mul(1u64.checked_shl(shift)?)
}

/// The size of the filesystem at `path` in GiB, rounded over the slack a filesystem may leave at
/// the end of its file; `None` when it holds none.
pub(super) fn filesystem_gib(path: &Path) -> Result<Option<u32>, DriverError> {
    let Some(bytes) = filesystem_bytes(path)? else {
        return Ok(None);
    };
    let gib = (bytes + FILLS_FILE_SLACK_BYTES) >> GIB_SHIFT;
    Ok(Some(u32::try_from(gib).unwrap_or(u32::MAX)))
}

/// How long a grow may take in a cold boot abandoned at `deadline` (its lease deadline) that then
/// waits up to `ready` for the daemon: what is left after those and [`GROW_RESERVE_SECS`], at most
/// [`GROW_TIMEOUT`]. So a slow grow stops itself, failing as a grow, before the lease drops the
/// boot; with no time left a grow fails at once.
#[must_use]
pub fn grow_budget(deadline: Duration, ready: Duration) -> u32 {
    let reserve = Duration::from_secs(GROW_RESERVE_SECS);
    let left = deadline.saturating_sub(ready).saturating_sub(reserve);
    let secs = left.min(GROW_TIMEOUT).as_secs();
    u32::try_from(secs).unwrap_or(u32::MAX)
}

/// Makes the volume at `path` at least `target` bytes and its filesystem fill the file, within
/// `limit`. Does nothing when both already hold. On `Err` the volume keeps every byte: at worst
/// the file is larger than its filesystem, which still mounts and which the next boot finishes.
pub(super) async fn grow_volume(
    tools: &dyn HostTools,
    path: &Path,
    target: u64,
    limit: Duration,
) -> Result<(), DriverError> {
    let len = std::fs::metadata(path)
        .map_err(|e| files::io_err(path, &e))?
        .len();
    let fills = filesystem_bytes(path)?.is_none_or(|fs| fs + FILLS_FILE_SLACK_BYTES >= len);
    if target <= len && fills {
        return Ok(());
    }
    tracing::info!(volume = %path.display(), from = len, to = target.max(len), "growing the volume");
    bounded_grow(path, limit, grow_steps(tools, path, target, len)).await
}

/// `steps`, failing clearly past `limit`; dropping them kills any tool they run.
async fn bounded_grow(
    path: &Path,
    limit: Duration,
    steps: impl std::future::Future<Output = Result<(), DriverError>>,
) -> Result<(), DriverError> {
    tokio::time::timeout(limit, steps)
        .await
        .map_err(|_| grow_failed(path, format!("timed out after {}s", limit.as_secs())))?
}

async fn grow_steps(
    tools: &dyn HostTools,
    path: &Path,
    target: u64,
    len: u64,
) -> Result<(), DriverError> {
    check_filesystem(tools, path).await?;
    if target > len {
        extend(path, target).map_err(|e| grow_failed(path, e))?;
        files::sync(vec![path.to_path_buf()])
            .await
            .map_err(|e| grow_failed(path, e))?;
    }
    tools
        .grow_ext4(path)
        .await
        .map_err(|e| grow_failed(path, e))?;
    files::sync(vec![path.to_path_buf()])
        .await
        .map_err(|e| grow_failed(path, e))
}

/// Sets the file at `path` to `target` bytes; the caller made sure that is larger.
fn extend(path: &Path, target: u64) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .set_len(target)
}

/// [`fsck`] as a step of a grow.
async fn check_filesystem(tools: &dyn HostTools, path: &Path) -> Result<(), DriverError> {
    fsck(tools, path)
        .await
        .map_err(|why| grow_failed(path, why))
}

/// `e2fsck -f -p`: an exit below [`E2FSCK_FAILED_FROM`] means the filesystem is clean now; `Err`
/// says why it is not, by exit status and the number of lines it printed, never by the lines: they
/// can name files inside the guest disk, and the message is logged. The child is killed if the
/// call is dropped.
pub(super) async fn fsck(tools: &dyn HostTools, path: &Path) -> Result<(), String> {
    let out = tools
        .check_ext4(path)
        .await
        .map_err(|e| format!("e2fsck: {e}"))?;
    match out.code {
        Some(code) if code < E2FSCK_FAILED_FROM => Ok(()),
        _ => Err(format!(
            "e2fsck: {}, {} lines of output",
            out.status,
            out.stdout.lines().count()
        )),
    }
}

#[cfg(test)]
#[path = "grow_tests.rs"]
mod tests;
