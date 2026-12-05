//! The local rescan: catches up with changes no event reported (made while the daemon was down,
//! or lost by the watcher) by comparing every local file with the version the server holds.

use std::collections::BTreeSet;
use std::io;

use tokio::time::Instant;

use super::local_only::KeptLocal;
use super::{is_ignored, safe_fs, sha_hex, FsChange, FsEvent, SyncError, Syncer, MAX_FILE_BYTES};

/// What a rescan did, file by file.
#[derive(Debug, Default)]
pub struct Rescanned {
    /// Files the server now holds after an upload by this rescan.
    pub uploaded: usize,
    /// Files whose content the server already held (or that cannot be read).
    pub unchanged: usize,
    /// Files that stayed on this VM only without an error: no agent to attribute them to, too
    /// large, too many links, or kept local by the upload.
    pub kept_local: usize,
    /// The first error of a file that failed; every file was still tried.
    pub error: Option<SyncError>,
}

/// The outcome of one file of a rescan.
enum Scanned {
    Uploaded,
    Unchanged,
    KeptLocal,
}

impl Syncer {
    /// Asks for a rescan at `now`; it runs once the debounce window closes, and requests made
    /// while one is waiting are covered by it.
    pub fn request_rescan(&mut self, now: Instant) {
        let change = FsChange::Rescan;
        self.debouncer.push(FsEvent { change, uid: None }, now);
    }

    /// Uploads every local regular file whose content differs from the version the server holds
    /// (or that the server never had), attributed by its owner uid. Symlinks are never followed
    /// and nothing is ever deleted on the server. A failing file does not stop the scan: the first
    /// error is returned once every file was tried.
    pub async fn rescan(&mut self) -> Result<(), SyncError> {
        let scanned = self.rescan_counted().await?;
        scanned.error.map_or(Ok(()), Err)
    }

    /// [`Self::rescan`], counting what happened to each file. `Err` only when the shared root
    /// cannot be listed; a file that failed is in [`Rescanned::error`].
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
        // A record of a multiply-linked name that is gone has nothing left to say.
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

    /// Uploads `rel` when its content is not the known server version.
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
        // Looked up under the on-disk name on purpose: an NFD name misses its NFC entry, so the
        // upload path renames the file to NFC, and the push finds the content unchanged and sends
        // nothing. Skipping it here would leave the NFD file for a later pull to duplicate.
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
