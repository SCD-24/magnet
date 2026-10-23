//! Server deletes (tombstones) applied to `/shared`.

use guard_proto::computer::v1::SharedFile;
use tokio::time::Instant;

use crate::sync::events::under;
use crate::sync::{safe_fs, sha_hex, FsChange, FsEvent, SyncError, Syncer};

impl Syncer {
    /// Applies the server delete of `file` (its last version): the local file goes only when its
    /// bytes, re-checked at unlink, are the version this VM last synced and no local write of it
    /// is waiting or being sent. Any other local file is kept and uploaded as a new file.
    /// Directories are left. A delete of a version older than the one synced here is stale and
    /// ignored. Returns whether a file was removed.
    pub(super) fn apply_tombstone(&mut self, file: SharedFile) -> Result<bool, SyncError> {
        let rel = file.path;
        if self
            .known
            .get(&rel)
            .is_some_and(|k| file.version < k.version)
        {
            tracing::warn!(
                path = rel,
                version = file.version,
                "stale server delete ignored"
            );
            return Ok(false);
        }
        self.diverged.remove(&rel);
        let Ok(Some(local)) = self.read_for_pull(&rel)? else {
            // Missing, or not a regular file in a synced path: nothing to remove.
            self.known.remove(&rel);
            return Ok(false);
        };
        // DECISION withdrawn: with nothing known, the local file used to be compared with the
        // deleted version. A file this VM deleted (which drops its known entry) and the agent
        // then recreated with the same bytes was unlinked for good. Only content this VM last
        // synced is removed now; without a known entry the file is kept.
        let synced = self
            .known
            .get(&rel)
            .map(|k| k.sha256.clone())
            .filter(|sha| *sha == sha_hex(&local.bytes) && !self.write_waiting(&rel));
        if let Some(sha) = synced {
            if safe_fs::remove_file_if(&self.cfg.root, &rel, &sha)? {
                // Dropped only now, so a failed unlink is retried against the same version.
                self.known.remove(&rel);
                self.debouncer.cancel_deleted(&rel);
                return Ok(true);
            }
        }
        tracing::warn!(
            path = rel,
            "deleted on the server but not the version synced here: local file kept and uploaded"
        );
        // The server holds no file there: the upload creates it (expected version 0).
        self.known.remove(&rel);
        let change = FsChange::Written { path: rel };
        let event = FsEvent {
            change,
            uid: Some(local.uid),
        };
        self.debouncer.push(event, Instant::now());
        Ok(false)
    }

    /// Whether local content at `rel` is still to be uploaded: a write or move waits for it, or
    /// is being handled.
    fn write_waiting(&self, rel: &str) -> bool {
        self.debouncer.has_write(rel) || self.in_flight.as_deref().is_some_and(|p| under(rel, p))
    }
}
