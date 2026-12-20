use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::config::FirecrackerConfig;
use super::files;
use super::layout::{archive_dir, VmLayout};
use super::shared_disk::ArchivedDisk;
use crate::driver::host_tools::HostTools;
use crate::driver::launcher::OpGuard;
use crate::driver::{ColdBootReason, DriverError};
use crate::snapshot_pack::PackError;

pub const MANIFEST: &str = "manifest.json";
pub const COLD_TIER_MARKER: &str = ".magnet-cold-tier";
const VOLUME: &str = "workspace.ext4";
const VOLUME_ID: &str = "volume-id";
const ROOTFS: &str = "rootfs.ext4";
const VMSTATE: &str = "snapshot/vmstate";
const MEM: &str = "snapshot/mem";
const KNOWN: [&str; 5] = [VOLUME, VOLUME_ID, ROOTFS, VMSTATE, MEM];
const SHARED: &str = "shared.ext4";
pub(super) const SHARED_KEY: &str = "shared_disk";
const STAGED: &str = ".restore";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub vm_id: String,
    pub files: Vec<(String, u64)>,
    pub volume_id_sha256: Option<String>,
    pub has_snapshot: bool,
    pub shared_disk: Option<ArchivedDisk>,
}

impl Manifest {
    #[must_use]
    pub fn has_volume(&self) -> bool {
        self.files.iter().any(|(p, _)| p == VOLUME)
    }

    fn objects(&self) -> Vec<(String, u64)> {
        let shared = self.shared_disk.iter().map(|d| (SHARED.to_string(), d.len));
        self.files.iter().cloned().chain(shared).collect()
    }

    fn to_json(&self) -> Value {
        let files: Vec<Value> = self
            .files
            .iter()
            .map(|(path, len)| json!({ "path": path, "len": len }))
            .collect();
        json!({
            "vm_id": self.vm_id,
            "files": files,
            "volume_id_sha256": self.volume_id_sha256,
            "has_snapshot": self.has_snapshot,
            SHARED_KEY: self.shared_disk.as_ref().map(ArchivedDisk::to_json),
        })
    }

    fn parse(v: &Value) -> Option<Self> {
        let file = |f: &Value| -> Option<(String, u64)> {
            let path = f.get("path")?.as_str()?;
            if !KNOWN.contains(&path) {
                return None;
            }
            Some((path.to_string(), f.get("len")?.as_u64()?))
        };
        Some(Self {
            vm_id: v.get("vm_id")?.as_str()?.to_string(),
            files: v
                .get("files")?
                .as_array()?
                .iter()
                .map(file)
                .collect::<Option<_>>()?,
            volume_id_sha256: match v.get("volume_id_sha256")? {
                Value::Null => None,
                s => Some(s.as_str()?.to_string()),
            },
            has_snapshot: v.get("has_snapshot")?.as_bool()?,
            shared_disk: ArchivedDisk::parse(v.get(SHARED_KEY)).ok()?,
        })
    }
}

pub fn cold_tier(cfg: &FirecrackerConfig) -> Result<(), DriverError> {
    let marker = cfg.archive_dir.join(COLD_TIER_MARKER);
    if marker.is_file() {
        Ok(())
    } else {
        Err(DriverError::cold_tier_unavailable(format!(
            "cold tier unavailable: {} is missing",
            marker.display()
        )))
    }
}

pub fn complete(cfg: &FirecrackerConfig, vm_id: &str) -> Result<Option<Manifest>, DriverError> {
    cold_tier(cfg)?;
    let path = archive_dir(cfg, vm_id)?.join(MANIFEST);
    let data = match std::fs::read(&path) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(files::io_err(&path, &e)),
    };
    serde_json::from_slice(&data)
        .ok()
        .and_then(|v| Manifest::parse(&v))
        .filter(|m| m.vm_id == vm_id)
        .map(Some)
        .ok_or_else(|| DriverError::new(format!("{}: invalid manifest", path.display())))
}

pub fn for_boot(
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
) -> Result<Option<Manifest>, DriverError> {
    if layout.workspace().exists() && cold_tier(cfg).is_err() {
        return Ok(None);
    }
    complete(cfg, layout.vm_id())
}

#[must_use]
pub fn has_snapshot(layout: &VmLayout) -> bool {
    layout.snapshot_vmstate().is_file() && layout.snapshot_mem().is_file()
}

#[must_use]
pub fn classify_pack_error(e: &PackError) -> Option<ColdBootReason> {
    match e {
        PackError::OwnerMismatch => Some(ColdBootReason::OwnerMismatch),
        PackError::BadMagic
        | PackError::UnsupportedMajor(_)
        | PackError::ManifestDigest
        | PackError::FrameDigest { .. }
        | PackError::BlobDigest { .. }
        | PackError::Truncated
        | PackError::Bounds(_)
        | PackError::Malformed(_)
        | PackError::Decompress { .. }
        | PackError::MissingBlob(_) => Some(ColdBootReason::SnapshotRejected),
        PackError::Io(_) | PackError::Poisoned => None,
    }
}

pub async fn quarantine(layout: &VmLayout) -> Result<PathBuf, DriverError> {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let target = layout.vm_dir().join(format!("{QUARANTINE}{secs}"));
    files::remove(&target).await?;
    files::rename(&layout.snapshot_dir(), &target)?;
    files::sync(vec![
        layout.vm_dir().to_path_buf(),
        layout.root().to_path_buf(),
    ])
    .await?;
    drop_older_quarantines(layout, &target).await;
    Ok(target)
}

const QUARANTINE: &str = "snapshot.quarantine-";

async fn drop_older_quarantines(layout: &VmLayout, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(layout.vm_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let quarantined = entry.file_name().to_string_lossy().starts_with(QUARANTINE);
        if quarantined && path != keep {
            if let Err(e) = files::remove(&path).await {
                tracing::warn!(vm_id = layout.vm_id(), error = %e, "deleting an older quarantine failed");
            }
        }
    }
}

pub fn archived(cfg: &FirecrackerConfig, layout: &VmLayout) -> Result<bool, DriverError> {
    Ok(!layout.workspace().exists() && complete(cfg, layout.vm_id())?.is_some())
}

pub fn archived_volume_id(
    cfg: &FirecrackerConfig,
    vm_id: &str,
) -> Result<Option<String>, DriverError> {
    cold_tier(cfg)?;
    let path = archive_dir(cfg, vm_id)?.join(VOLUME_ID);
    Ok(std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string()))
}

pub async fn archive(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    let vm_id = layout.vm_id();
    cold_tier(cfg)?;
    clean_tmp(cfg, vm_id).await?;
    if !layout.workspace().exists() && complete(cfg, vm_id)?.is_some() {
        return remove_local(layout).await;
    }
    let local = local_files(layout)?;
    let tmp = cfg
        .archive_dir
        .join(format!("{vm_id}.tmp-{}", ulid::Ulid::generate()));
    guard.track_temp(tmp.clone());
    files::mkdir(&tmp.join("snapshot"))?;
    for rel in &local {
        tools
            .copy_sparse(&layout.root().join(rel), &tmp.join(rel))
            .await?;
    }
    let mut synced: Vec<PathBuf> = local.iter().map(|rel| tmp.join(rel)).collect();
    synced.push(tmp.join("snapshot"));
    files::sync(synced).await?;
    let manifest = manifest_of(layout, &local)?;
    verify(
        &manifest.objects(),
        manifest.volume_id_sha256.as_deref(),
        |rel| tmp.join(rel),
    )?;
    let json = manifest.to_json().to_string();
    files::write_synced(&tmp.join(MANIFEST), json.as_bytes()).await?;
    files::sync(vec![tmp.clone()]).await?;
    let dir = archive_dir(cfg, vm_id)?;
    cold_tier(cfg)?;
    remove_archive(&dir).await?;
    files::rename(&tmp, &dir)?;
    files::sync(vec![cfg.archive_dir.clone()]).await?;
    cold_tier(cfg)?;
    remove_local(layout).await
}

pub async fn fetch(
    tools: &dyn HostTools,
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    manifest: &Manifest,
    with_snapshot: bool,
    guard: &mut OpGuard,
) -> Result<(), DriverError> {
    cold_tier(cfg)?;
    let dir = archive_dir(cfg, layout.vm_id())?;
    let mut wanted: Vec<(String, u64)> = manifest
        .objects()
        .into_iter()
        .filter(|(rel, _)| with_snapshot || [VOLUME, VOLUME_ID, SHARED].contains(&rel.as_str()))
        .collect();
    wanted.sort_by_key(|(rel, _)| rel == VOLUME);
    let sha = manifest.volume_id_sha256.as_deref();
    verify(&wanted, sha, |rel| dir.join(rel))?;
    let root = layout.root();
    let staged = |rel: &str| root.join(format!("{rel}{STAGED}"));
    files::mkdir(&layout.snapshot_dir())?;
    files::own(cfg, &layout.snapshot_dir())?;
    let mut synced = vec![root.to_path_buf(), layout.snapshot_dir()];
    for (rel, _) in &wanted {
        let tmp = staged(rel);
        files::remove(&tmp).await?;
        guard.track_temp(tmp.clone());
        tools.copy_sparse(&dir.join(rel), &tmp).await?;
        files::own(cfg, &tmp)?;
        synced.push(tmp);
    }
    files::sync(synced).await?;
    verify(&wanted, sha, staged)?;
    for (rel, _) in &wanted {
        files::rename(&staged(rel), &root.join(rel))?;
    }
    files::sync(vec![root.to_path_buf(), layout.snapshot_dir()]).await
}

pub async fn discard(cfg: &FirecrackerConfig, vm_id: &str) -> Result<(), DriverError> {
    cold_tier(cfg)?;
    remove_archive(&archive_dir(cfg, vm_id)?).await?;
    files::sync(vec![cfg.archive_dir.clone()]).await
}

async fn remove_archive(dir: &Path) -> Result<(), DriverError> {
    files::remove(&dir.join(MANIFEST)).await?;
    files::remove(dir).await
}

pub(crate) async fn clean_tmp(cfg: &FirecrackerConfig, vm_id: &str) -> Result<(), DriverError> {
    let prefix = format!("{vm_id}.tmp-");
    let entries =
        std::fs::read_dir(&cfg.archive_dir).map_err(|e| files::io_err(&cfg.archive_dir, &e))?;
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            tracing::info!(vm_id, path = %entry.path().display(), "removing interrupted archive");
            files::remove(&entry.path()).await?;
        }
    }
    Ok(())
}

fn local_files(layout: &VmLayout) -> Result<Vec<&'static str>, DriverError> {
    let mut local = Vec::new();
    if layout.shared_disk().exists() {
        local.push(SHARED);
    }
    if !layout.workspace().exists() {
        return Ok(local);
    }
    local.push(VOLUME);
    if layout.volume_id().exists() {
        local.push(VOLUME_ID);
    }
    if has_snapshot(layout) {
        if !layout.rootfs().exists() {
            return Err(DriverError::new(format!(
                "vm {}: snapshot without its rootfs",
                layout.vm_id()
            )));
        }
        local.extend([ROOTFS, VMSTATE, MEM]);
    }
    Ok(local)
}

fn manifest_of(layout: &VmLayout, local: &[&str]) -> Result<Manifest, DriverError> {
    let mut entries = Vec::new();
    for rel in local.iter().filter(|rel| **rel != SHARED) {
        let src = layout.root().join(rel);
        let len = std::fs::metadata(&src).map_err(|e| files::io_err(&src, &e))?;
        entries.push(((*rel).to_string(), len.len()));
    }
    let shared_disk = if local.contains(&SHARED) {
        Some(ArchivedDisk::of(&layout.shared_disk())?)
    } else {
        None
    };
    let sha = local
        .contains(&VOLUME_ID)
        .then(|| files::sha256_file(&layout.volume_id()))
        .transpose()?;
    Ok(Manifest {
        vm_id: layout.vm_id().to_string(),
        files: entries,
        volume_id_sha256: sha,
        has_snapshot: local.contains(&VMSTATE),
        shared_disk,
    })
}

async fn remove_local(layout: &VmLayout) -> Result<(), DriverError> {
    for path in [
        layout.workspace(),
        layout.shared_disk(),
        layout.volume_id(),
        layout.snapshot_dir(),
        layout.rootfs(),
        layout.kernel(),
    ] {
        files::remove(&path).await?;
    }
    if layout.root().exists() {
        files::sync(vec![layout.root().to_path_buf()]).await?;
    }
    Ok(())
}

fn verify(
    wanted: &[(String, u64)],
    sha: Option<&str>,
    path_of: impl Fn(&str) -> PathBuf,
) -> Result<(), DriverError> {
    for (rel, len) in wanted {
        let path = path_of(rel);
        let got = std::fs::metadata(&path).map_err(|e| files::io_err(&path, &e))?;
        if got.len() != *len {
            return Err(DriverError::new(format!(
                "{}: {} bytes, manifest says {len}",
                path.display(),
                got.len()
            )));
        }
        if rel == VOLUME_ID && Some(files::sha256_file(&path)?.as_str()) != sha {
            return Err(DriverError::new(format!(
                "{}: checksum mismatch",
                path.display()
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "archive_tests.rs"]
pub(crate) mod tests;
