//! The root disk of a cold boot: the per-VM copy at [`VmLayout::rootfs`] is kept when it was
//! copied from the image that is current now, else replaced by a fresh copy of the image. The
//! marker at [`VmLayout::rootfs_image`] records the digest of the image the disk was copied from.

use std::path::Path;

use super::layout::VmLayout;
use super::{files, grow};
use crate::driver::host_tools::HostTools;
use crate::driver::DriverError;

/// Keeps the root disk when `fresh` is false, the disk exists, its marker equals `digest` (the
/// current image's) and `e2fsck -f -p` passes on it. Otherwise deletes marker and disk, copies
/// `image` sparsely and, once the copy is synced, records `digest` in the marker (temp file,
/// renamed); an image without a digest gets no marker, so its disk is never kept. Logs which
/// branch was taken and why. On `Err` there is no marker, so the next boot copies again.
pub(super) async fn prepare(
    tools: &dyn HostTools,
    layout: &VmLayout,
    image: &Path,
    digest: Option<&str>,
    fresh: bool,
) -> Result<(), DriverError> {
    let vm_id = layout.vm_id();
    let Err(reason) = keepable(tools, layout, digest, fresh).await else {
        tracing::info!(
            vm_id,
            decision = "keep",
            reason = "copied from the current image",
            "root disk"
        );
        return Ok(());
    };
    tracing::info!(vm_id, decision = "fresh", reason = %reason, "root disk");
    copy_fresh(tools, layout, image, digest).await
}

/// `Ok` when the root disk may be kept, else why not.
async fn keepable(
    tools: &dyn HostTools,
    layout: &VmLayout,
    digest: Option<&str>,
    fresh: bool,
) -> Result<(), String> {
    if fresh {
        return Err("a fresh root disk was asked for".into());
    }
    let disk = layout.rootfs();
    if !disk.exists() {
        return Err("no root disk".into());
    }
    let Some(digest) = digest else {
        return Err("the image records no digest".into());
    };
    match std::fs::read_to_string(layout.rootfs_image()) {
        Ok(marker) if marker == digest => {}
        Ok(marker) => return Err(format!("the image changed from {marker}")),
        Err(e) => return Err(format!("no marker: {e}")),
    }
    grow::fsck(tools, &disk)
        .await
        .map_err(|why| format!("file-system check failed: {why}"))
}

/// Replaces marker and disk with a fresh sparse copy of `image`, then records `digest`.
async fn copy_fresh(
    tools: &dyn HostTools,
    layout: &VmLayout,
    image: &Path,
    digest: Option<&str>,
) -> Result<(), DriverError> {
    let (disk, marker) = (layout.rootfs(), layout.rootfs_image());
    files::remove(&marker).await?;
    files::remove(&disk).await?;
    files::sync(vec![layout.root().to_path_buf()]).await?;
    tools.copy_sparse(image, &disk).await?;
    let Some(digest) = digest else {
        return Ok(());
    };
    files::sync(vec![disk]).await?;
    let tmp = marker.with_extension("image.tmp");
    files::write_synced(&tmp, digest.as_bytes()).await?;
    files::rename(&tmp, &marker)?;
    files::sync(vec![layout.root().to_path_buf()]).await
}

#[cfg(test)]
#[path = "rootfs_tests.rs"]
mod tests;
