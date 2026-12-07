//! Shared-folder writes by an agent running in a VM: validation, authorization, presigned
//! upload/download URLs and the persistence seam (`SharedStore`, implemented by `PgStore`).
//!
//! File bytes live in S3/MinIO under `shared/<user_id>/<agent_id>/<sha256>` (content addressed
//! per uploading agent; an upload link accepts only the declared hash and length); only the
//! metadata row (`computer.shared_file`) and one untrusted `shared_file.*` audit event per
//! change are written here.

mod backfill;
mod error;
mod listing;
mod model;
mod objects;
mod scope;
mod sweep;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use crate::clock::Clock;
use crate::config::MAX_SHARED_FILE_BYTES;
use crate::presign::{is_sha256, object_key, EXPIRES_SECS};
use crate::shared_path;
use crate::store::{shared_access, DesktopState, VmStore};

pub use backfill::{
    backfill_orphans, classify_key, BackfillLimits, BackfillReport, BackfillStop, KeyDisposition,
    KeyShape, ListCursor, OrphanCounts, OrphanStore, BACKFILL_MIN_AGE_SECS,
};
pub use error::SharedError;
pub use listing::{ListPage, ListedObject};
pub use model::{check_version, Caller, Change, Cursor, NewFile, SharedFile, SharedStore};
pub use objects::{BucketVersioning, DeleteFailure, ObjectStore, S3Objects};
pub use scope::{check_write, write_target, RoomMembership, SyncWriteScope, WriteTarget};
pub use sweep::{
    key_belongs_to, run_release_sweep_loop, sweep_pass, sweep_releases, Discarded, ReleaseHealth,
    ReleaseStore, ReleaseSweepMode, SweepLimits, SweepReport, DELETE_SETTLE_SECS, MARK_ALERT_SECS,
    RELEASE_SWEEP_INTERVAL, RELEASE_WINDOW_SECS, STALL_ALERT_SECS,
};

/// Content type when a write names none.
pub const DEFAULT_CONTENT_TYPE: &str = "application/octet-stream";
/// Longest accepted content type.
const MAX_CONTENT_TYPE_BYTES: usize = 255;
/// Page size when a request names none.
pub const DEFAULT_PAGE: i32 = 100;
/// Largest page.
pub const MAX_PAGE: i32 = 500;
/// Event types appended per change.
pub const EVENT_WRITTEN: &str = "shared_file.written";
/// See [`EVENT_WRITTEN`].
pub const EVENT_MOVED: &str = "shared_file.moved";
/// See [`EVENT_WRITTEN`].
pub const EVENT_DELETED: &str = "shared_file.deleted";

/// Fails with [`SharedError::ObjectMissing`] unless `key` exists in `objects` with exactly
/// `size_bytes` bytes.
pub async fn ensure_object(
    objects: &dyn ObjectStore,
    key: &str,
    size_bytes: i64,
    now: i64,
) -> Result<(), SharedError> {
    match objects.size(key, now).await {
        Ok(Some(n)) if n == size_bytes => Ok(()),
        Ok(_) => Err(SharedError::ObjectMissing),
        Err(e) => Err(SharedError::Backend(e)),
    }
}

/// A presigned upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upload {
    /// Where to PUT the bytes.
    pub url: String,
    /// `shared/<user_id>/<agent_id>/<sha256>`
    pub object_key: String,
    /// Unix seconds at which `url` stops working.
    pub expires_at: i64,
}

/// A page of the change feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Changes {
    /// Changes with their download URL (empty for a tombstone or a key outside the user's
    /// prefix).
    pub files: Vec<(Change, String)>,
    /// Cursor to continue from.
    pub next_cursor: String,
    /// Unix seconds at which the URLs stop working.
    pub expires_at: i64,
}

/// The shared-file service.
pub struct SharedFiles {
    vms: Arc<dyn VmStore>,
    store: Arc<dyn SharedStore>,
    objects: Option<Arc<dyn ObjectStore>>,
    clock: Arc<dyn Clock>,
    quota: i64,
    write_scope: SyncWriteScope,
}

fn content_type_of(raw: &str) -> Result<String, SharedError> {
    if raw.is_empty() {
        return Ok(DEFAULT_CONTENT_TYPE.to_string());
    }
    if raw.len() > MAX_CONTENT_TYPE_BYTES || raw.chars().any(char::is_control) {
        return Err(SharedError::Invalid("invalid_content_type"));
    }
    Ok(raw.to_string())
}

fn expected_of(v: Option<i32>) -> Result<Option<i32>, SharedError> {
    match v {
        Some(n) if n < 0 => Err(SharedError::Invalid("invalid_expected_version")),
        other => Ok(other),
    }
}

impl SharedFiles {
    /// Creates the service; without `objects`, every call fails with `Unavailable`.
    #[must_use]
    pub fn new(
        vms: Arc<dyn VmStore>,
        store: Arc<dyn SharedStore>,
        objects: Option<Arc<dyn ObjectStore>>,
        clock: Arc<dyn Clock>,
        quota: i64,
    ) -> Self {
        Self {
            vms,
            store,
            objects,
            clock,
            quota,
            write_scope: SyncWriteScope::Off,
        }
    }

    /// Holds put, commit, move and delete to `scope` (here [`SyncWriteScope::Off`] until set;
    /// the runtime passes its configured scope, [`SyncWriteScope::Enforce`] by default).
    #[must_use]
    pub fn with_write_scope(mut self, scope: SyncWriteScope) -> Self {
        self.write_scope = scope;
        self
    }

    /// Refuses a write to the stored `path` that the write scope keeps from the caller (see
    /// [`check_write`]): `OutsideAgentFolder`, whose `path_outside_agent_folder` the VM daemon
    /// answers by moving the file to the writer's `misplaced/` folder.
    async fn check_scope(&self, c: &Caller, path: &str) -> Result<(), SharedError> {
        if self.write_scope == SyncWriteScope::Off {
            return Ok(());
        }
        check_write(self.store.as_ref(), &c.user_id, &c.agent_id, path).await
    }

    fn objects(&self) -> Result<&Arc<dyn ObjectStore>, SharedError> {
        self.objects.as_ref().ok_or(SharedError::Unavailable)
    }

    /// The caller's VM must belong to the user, host an open desktop of the agent and be a
    /// shared VM or, for an isolated VM, the agent's stored `shared_enabled` setting must be on
    /// right now (read live, so turning it off denies the very next call).
    async fn authorize(&self, c: &Caller) -> Result<(), SharedError> {
        let vm = self
            .vms
            .get_by_id(&c.user_id, &c.vm_id)
            .await?
            .ok_or(SharedError::Denied)?;
        if !shared_access(self.vms.as_ref(), &vm, &c.agent_id).await? {
            return Err(SharedError::Denied);
        }
        match self.vms.desktop(&vm, &c.agent_id).await? {
            Some(d) if d.state != DesktopState::Closed => Ok(()),
            _ => Err(SharedError::Denied),
        }
    }

    fn validate_write(
        path: &str,
        sha256: &str,
        size_bytes: i64,
        content_type: &str,
    ) -> Result<NewFile, SharedError> {
        if !is_sha256(sha256) {
            return Err(SharedError::Invalid("invalid_sha256"));
        }
        if !(0..=MAX_SHARED_FILE_BYTES).contains(&size_bytes) {
            return Err(SharedError::Invalid("file_too_large"));
        }
        Ok(NewFile {
            path: shared_path::normalize(path)?,
            sha256: sha256.to_string(),
            size_bytes,
            content_type: content_type_of(content_type)?,
        })
    }

    /// Validates a write and presigns its upload; changes nothing in the database.
    pub async fn put(
        &self,
        c: &Caller,
        path: &str,
        sha256: &str,
        size_bytes: i64,
        content_type: &str,
        expected_version: Option<i32>,
    ) -> Result<Upload, SharedError> {
        let file = Self::validate_write(path, sha256, size_bytes, content_type)?;
        self.check_scope(c, &file.path).await?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        let objects = self.objects()?;
        self.store
            .check_write(&c.user_id, &file.path, size_bytes, expected, self.quota)
            .await?;
        let now = self.clock.now_secs();
        let key = object_key(&c.user_id, &c.agent_id, sha256);
        let url = objects
            .put_url(&key, sha256, size_bytes, now)
            .map_err(SharedError::Backend)?;
        Ok(Upload {
            url,
            object_key: key,
            expires_at: now + EXPIRES_SECS,
        })
    }

    /// Records an uploaded object as the file at `path`.
    pub async fn commit(
        &self,
        c: &Caller,
        path: &str,
        sha256: &str,
        size_bytes: i64,
        content_type: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let file = Self::validate_write(path, sha256, size_bytes, content_type)?;
        self.check_scope(c, &file.path).await?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        let objects = self.objects()?;
        let key = object_key(&c.user_id, &c.agent_id, sha256);
        let now = self.clock.now_secs();
        // Early, lock-free check: refuses a missing upload before a transaction is opened. The
        // store repeats it under the per-user lock.
        ensure_object(objects.as_ref(), &key, size_bytes, now).await?;
        self.store
            .commit(c, &file, expected, self.quota, objects.as_ref(), now)
            .await
    }

    /// Renames a file.
    pub async fn rename(
        &self,
        c: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let (from, to) = (shared_path::normalize(from)?, shared_path::normalize(to)?);
        if from == to {
            return Err(SharedError::Invalid("same_path"));
        }
        self.check_scope(c, &from).await?;
        self.check_scope(c, &to).await?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        self.store.rename(c, &from, &to, expected).await
    }

    /// Deletes a file.
    pub async fn delete(
        &self,
        c: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let path = shared_path::normalize(path)?;
        self.check_scope(c, &path).await?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        self.store.remove(c, &path, expected).await
    }

    /// Changes after `cursor` in commit order, with download URLs for live files.
    pub async fn changes(
        &self,
        c: &Caller,
        cursor: &str,
        limit: i32,
    ) -> Result<Changes, SharedError> {
        let after = Cursor::parse(cursor)?;
        let limit = match limit {
            0 => DEFAULT_PAGE,
            1..=MAX_PAGE => limit,
            _ => return Err(SharedError::Invalid("invalid_limit")),
        };
        self.authorize(c).await?;
        let objects = self.objects()?;
        let now = self.clock.now_secs();
        let rows = self
            .store
            .changes(&c.user_id, &after, i64::from(limit))
            .await?;
        let next_cursor = rows
            .last()
            .map_or(after, |c| Cursor { seq: c.seq })
            .to_string();
        let shared_prefix = format!("shared/{}/", c.user_id);
        let upload_prefix = format!("{}/", c.user_id);
        let files = rows
            .into_iter()
            .map(|c| {
                let key = &c.file.object_key;
                let url = if !c.deleted
                    && (key.starts_with(&shared_prefix) || key.starts_with(&upload_prefix))
                {
                    objects.get_url(key, now)
                } else {
                    String::new()
                };
                (c, url)
            })
            .collect();
        Ok(Changes {
            files,
            next_cursor,
            expires_at: now + EXPIRES_SECS,
        })
    }
}
