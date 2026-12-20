use std::path::Path;
use std::time::Duration;

use super::files;
use crate::driver::host_tools::HostTools;
use crate::driver::DriverError;
use crate::size::WORKSPACE_GROW_FAILED;

pub const GROW_TIMEOUT_SECS: u64 = 240;
pub const GROW_TIMEOUT: Duration = Duration::from_secs(GROW_TIMEOUT_SECS);
pub const GROW_RESERVE_SECS: u64 = 30;
pub(super) const GIB_SHIFT: u32 = 30;
const FILLS_FILE_SLACK_BYTES: u64 = 128 << 20;
const E2FSCK_FAILED_FROM: i32 = 4;

const SUPERBLOCK_OFFSET: u64 = 1024;
const SUPERBLOCK_READ: usize = 344;
const BLOCKS_LO: usize = 0x04;
const LOG_BLOCK_SIZE: usize = 0x18;
const MAGIC: usize = 0x38;
const EXT_MAGIC: u16 = 0xEF53;
const FEATURE_INCOMPAT: usize = 0x60;
const FEATURE_64BIT: u32 = 0x80;
const BLOCKS_HI: usize = 0x150;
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

pub(super) fn filesystem_gib(path: &Path) -> Result<Option<u32>, DriverError> {
    let Some(bytes) = filesystem_bytes(path)? else {
        return Ok(None);
    };
    let gib = (bytes + FILLS_FILE_SLACK_BYTES) >> GIB_SHIFT;
    Ok(Some(u32::try_from(gib).unwrap_or(u32::MAX)))
}

#[must_use]
pub fn grow_budget(deadline: Duration, ready: Duration) -> u32 {
    let reserve = Duration::from_secs(GROW_RESERVE_SECS);
    let left = deadline.saturating_sub(ready).saturating_sub(reserve);
    let secs = left.min(GROW_TIMEOUT).as_secs();
    u32::try_from(secs).unwrap_or(u32::MAX)
}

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

fn extend(path: &Path, target: u64) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .set_len(target)
}

async fn check_filesystem(tools: &dyn HostTools, path: &Path) -> Result<(), DriverError> {
    fsck(tools, path)
        .await
        .map_err(|why| grow_failed(path, why))
}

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
