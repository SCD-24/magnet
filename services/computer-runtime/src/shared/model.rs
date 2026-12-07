//! Shared-file records and the persistence seam (`SharedStore`, implemented by `PgStore`).

use std::fmt;

use async_trait::async_trait;

use super::{ObjectStore, RoomMembership, SharedError};

/// The agent a call acts for, on the VM it comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// Owning user.
    pub user_id: String,
    /// VM the call comes from (equal to the caller's SPIFFE identity).
    pub vm_id: String,
    /// Agent whose desktop the call acts for.
    pub agent_id: String,
}

impl Caller {
    /// The `updated_by` / event source of this caller's changes.
    #[must_use]
    pub fn actor(&self) -> String {
        format!("agent:{}", self.agent_id)
    }
}

/// A stored shared file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedFile {
    /// Row id (ULID), stable across rewrites and moves.
    pub id: String,
    /// Normalised relative path.
    pub path: String,
    /// Object key of the content.
    pub object_key: String,
    /// Content size.
    pub size_bytes: i64,
    /// MIME type.
    pub content_type: String,
    /// Lowercase hex SHA-256 of the content.
    pub sha256: String,
    /// Starts at 1, bumped by every write or move.
    pub version: i32,
    /// `agent:<id>` or `platform-api`.
    pub updated_by: String,
    /// Unix microseconds of the last change.
    pub updated_at_micros: i64,
}

/// What a commit records.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewFile {
    /// Normalised path.
    pub path: String,
    /// Content hash.
    pub sha256: String,
    /// Content size.
    pub size_bytes: i64,
    /// MIME type.
    pub content_type: String,
}

/// One entry of the change feed: a live file, or the tombstone of a deleted or moved-away path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    /// The file; for a tombstone only `path`, `version`, `sha256` and `updated_at_micros` (the
    /// deletion time) are set.
    pub file: SharedFile,
    /// The path was deleted or moved away.
    pub deleted: bool,
    /// Commit-ordered position in the user's feed.
    pub seq: i64,
}

/// Position in the change feed: the last seen `seq`; the default starts at the beginning.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Cursor {
    /// Feed position of the last seen change.
    pub seq: i64,
}

impl Cursor {
    /// Parses `s<seq>`; empty, and the `<micros>.<id>` form of older runtimes, are the beginning.
    pub fn parse(s: &str) -> Result<Self, SharedError> {
        if s.is_empty() || is_legacy(s) {
            return Ok(Self::default());
        }
        s.strip_prefix('s')
            .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|n| n.parse::<i64>().ok())
            .map(|seq| Self { seq })
            .ok_or(SharedError::Invalid("bad_cursor"))
    }
}

/// `<micros>.<id>`: the cursor of a runtime that ordered the feed by update time.
fn is_legacy(s: &str) -> bool {
    s.split_once('.').is_some_and(|(m, id)| {
        m.parse::<i64>().is_ok_and(|m| m >= 0) && !id.is_empty() && id.len() <= 64
    })
}

impl fmt::Display for Cursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.seq == 0 {
            Ok(())
        } else {
            write!(f, "s{}", self.seq)
        }
    }
}

/// Persistence of shared-file metadata. Every call runs in one transaction scoped to
/// `user_id` (row-level security) that is serialised per user, so the quota and version checks
/// cannot race. Changes append their audit event in the same transaction. Room membership
/// ([`RoomMembership`]) decides the agents' write scope.
#[async_trait]
pub trait SharedStore: RoomMembership + Send + Sync {
    /// Fails if writing `size_bytes` at `path` would break `expected_version` or the `quota`.
    async fn check_write(
        &self,
        user_id: &str,
        path: &str,
        size_bytes: i64,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<(), SharedError>;

    /// Creates or replaces the file at `file.path`; appends `shared_file.written`. Once the
    /// per-user lock is held, re-checks with [`ensure_object`](super::ensure_object) that the
    /// uploaded object still exists in `objects` (read at `now`). That keeps the new row from
    /// pointing at a missing object only if whatever removes objects holds the same lock until
    /// its `delete_object` has returned. The sweep (`ReleaseStore::discard_release`) meets that
    /// requirement; the inline discards of the files tool and the web delete do not. A key whose
    /// release row is marked `delete_attempted_at` (the sweep's delete had no clear result) and that
    /// no file references is refused as `ObjectMissing` without asking the store: that delete may
    /// still be carried out, so the object's presence proves nothing until a later sweep run gets
    /// a clear result and removes the row (#1450).
    async fn commit(
        &self,
        caller: &Caller,
        file: &NewFile,
        expected_version: Option<i32>,
        quota: i64,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<SharedFile, SharedError>;

    /// Renames `from` to `to`; appends `shared_file.moved`.
    async fn rename(
        &self,
        caller: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError>;

    /// Deletes the file, returning its last state; appends `shared_file.deleted`.
    async fn remove(
        &self,
        caller: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError>;

    /// Up to `limit` changes after `after`, in commit order.
    async fn changes(
        &self,
        user_id: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<Change>, SharedError>;
}

/// Checks `expected` against the current version of a file (`None`: absent).
pub fn check_version(expected: Option<i32>, current: Option<i32>) -> Result<(), SharedError> {
    match expected {
        None => Ok(()),
        Some(0) if current.is_none() => Ok(()),
        Some(v) if v > 0 && current == Some(v) => Ok(()),
        Some(_) => Err(SharedError::VersionConflict),
    }
}
