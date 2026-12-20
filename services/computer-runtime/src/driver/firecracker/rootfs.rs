use std::path::Path;

use super::layout::VmLayout;
use super::{files, grow};
use crate::driver::host_tools::HostTools;
use crate::driver::DriverError;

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
