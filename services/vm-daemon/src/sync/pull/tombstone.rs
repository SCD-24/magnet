use guard_proto::computer::v1::SharedFile;
use tokio::time::Instant;

use crate::sync::events::under;
use crate::sync::{safe_fs, sha_hex, FsChange, FsEvent, SyncError, Syncer};

impl Syncer {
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
            self.known.remove(&rel);
            return Ok(false);
        };
        let synced = self
            .known
            .get(&rel)
            .map(|k| k.sha256.clone())
            .filter(|sha| *sha == sha_hex(&local.bytes) && !self.write_waiting(&rel));
        if let Some(sha) = synced {
            if safe_fs::remove_file_if(&self.cfg.root, &rel, &sha)? {
                self.known.remove(&rel);
                self.debouncer.cancel_deleted(&rel);
                return Ok(true);
            }
        }
        tracing::warn!(
            path = rel,
            "deleted on the server but not the version synced here: local file kept and uploaded"
        );
        self.known.remove(&rel);
        let change = FsChange::Written { path: rel };
        let event = FsEvent {
            change,
            uid: Some(local.uid),
        };
        self.debouncer.push(event, Instant::now());
        Ok(false)
    }

    fn write_waiting(&self, rel: &str) -> bool {
        self.debouncer.has_write(rel) || self.in_flight.as_deref().is_some_and(|p| under(rel, p))
    }
}
