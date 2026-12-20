use std::collections::BTreeSet;
use std::io;

use tokio::time::Instant;

use super::local_only::KeptLocal;
use super::{is_ignored, safe_fs, sha_hex, FsChange, FsEvent, SyncError, Syncer, MAX_FILE_BYTES};

#[derive(Debug, Default)]
pub struct Rescanned {
    pub uploaded: usize,
    pub unchanged: usize,
    pub kept_local: usize,
    pub error: Option<SyncError>,
}

enum Scanned {
    Uploaded,
    Unchanged,
    KeptLocal,
}

impl Syncer {
    pub fn request_rescan(&mut self, now: Instant) {
        let change = FsChange::Rescan;
        self.debouncer.push(FsEvent { change, uid: None }, now);
    }

    pub async fn rescan(&mut self) -> Result<(), SyncError> {
        let scanned = self.rescan_counted().await?;
        scanned.error.map_or(Ok(()), Err)
    }

    pub async fn rescan_counted(&mut self) -> Result<Rescanned, SyncError> {
        let root = self.cfg.root.clone();
        let entries = safe_fs::list_files(&root, "")?;
        let mut out = Rescanned::default();
        let mut seen = BTreeSet::new();
        for entry in entries {
            if !entry.is_file || is_ignored(&entry.rel) {
                continue;
            }
            seen.insert(entry.rel.clone());
            match self.rescan_file(&entry.rel).await {
                Ok(Scanned::Uploaded) => out.uploaded += 1,
                Ok(Scanned::Unchanged) => out.unchanged += 1,
                Ok(Scanned::KeptLocal) => out.kept_local += 1,
                Err(e) => {
                    tracing::warn!(path = entry.rel, error = %e, "shared rescan: file failed");
                    out.error.get_or_insert(e);
                }
            }
        }
        self.kept_local
            .retain(|rel, why| *why != KeptLocal::MultiplyLinked || seen.contains(rel));
        let missing = self.known.keys().filter(|k| !seen.contains(*k)).count();
        tracing::info!(
            uploaded = out.uploaded,
            unchanged = out.unchanged,
            kept_local = out.kept_local,
            known_but_missing = missing,
            "shared rescan done"
        );
        Ok(out)
    }

    async fn rescan_file(&mut self, rel: &str) -> Result<Scanned, SyncError> {
        let read = match safe_fs::read_file(&self.cfg.root, rel, MAX_FILE_BYTES) {
            Ok(Some(read)) => read,
            Ok(None) => return Ok(Scanned::Unchanged),
            Err(e) if e.kind() == io::ErrorKind::FileTooLarge => {
                tracing::warn!(path = rel, "file too large to sync");
                self.keep_local(rel, KeptLocal::Refused { code: None });
                return Ok(Scanned::KeptLocal);
            }
            Err(e) if safe_fs::is_multiply_linked_err(&e) => {
                super::push::warn_multiply_linked(rel);
                self.keep_local(rel, KeptLocal::MultiplyLinked);
                return Ok(Scanned::KeptLocal);
            }
            Err(e) if safe_fs::is_unusable_path(&e) => return Ok(Scanned::Unchanged),
            Err(e) => return Err(e.into()),
        };
        let sha256 = sha_hex(&read.bytes);
        if self.known.get(rel).is_some_and(|k| k.sha256 == sha256) {
            return Ok(Scanned::Unchanged);
        }
        let saved = self.upload_file(rel, Some(read.uid)).await?;
        Ok(if saved {
            Scanned::Uploaded
        } else {
            Scanned::KeptLocal
        })
    }
}
