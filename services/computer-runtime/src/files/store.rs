//! The persistence seam of the agent's files.

use async_trait::async_trait;

use super::AttachmentSource;
use crate::shared::{Caller, RoomMembership, SharedError, SharedFile};

/// A write that the store applies atomically.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileWrite {
    /// Stored path (`agents/<agent_id>/...`).
    pub path: String,
    /// The agent's folder prefix, for its quota.
    pub folder: String,
    /// Where the bytes already are.
    pub object_key: String,
    /// Content hash.
    pub sha256: String,
    /// Content size.
    pub size_bytes: i64,
    /// MIME type.
    pub content_type: String,
    /// Version the file must have (0: must not exist).
    pub expected_version: Option<i32>,
    /// Most bytes the agent may keep under `folder`.
    pub folder_quota: i64,
    /// Most bytes the user may keep in the whole shared folder.
    pub user_quota: i64,
}

/// What a write changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    /// The stored file.
    pub file: SharedFile,
    /// Whether the path did not exist before.
    pub created: bool,
    /// The superseded object, when no other file still uses it.
    pub discard: Option<String>,
}

/// What a delete removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Removed {
    /// The deleted file's last state.
    pub file: SharedFile,
    /// Its object, when no other file still uses it.
    pub discard: Option<String>,
}

/// Persistence of the agent's files. Every call runs in one transaction scoped to the user
/// (row-level security), serialised on the same per-user lock as the other shared-file writers,
/// and a change appends its untrusted `shared_file.*` audit event in that transaction. Events
/// carry `{path, version, size_bytes, sha256}`, never content. Room membership
/// ([`RoomMembership`]) decides where the agent may write.
#[async_trait]
pub trait FileStore: AttachmentSource + RoomMembership + Send + Sync {
    /// The file at the stored `path`.
    async fn get(&self, user_id: &str, path: &str) -> Result<Option<SharedFile>, SharedError>;

    /// Up to `limit` files whose stored path starts with `prefix` and sorts after `after`,
    /// ordered by path.
    async fn list(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError>;

    /// Creates or replaces the file; `VersionConflict` or `QuotaExceeded` change nothing.
    async fn write(&self, agent: &Caller, write: &FileWrite) -> Result<Written, SharedError>;

    /// Deletes the file; `NotFound` or `VersionConflict` change nothing.
    async fn remove(
        &self,
        agent: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Removed, SharedError>;
}

/// Limits applied to every write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileLimits {
    /// Most bytes one agent may keep under its folder.
    pub agent_quota: i64,
    /// Most bytes one user may keep in the shared folder.
    pub user_quota: i64,
}
