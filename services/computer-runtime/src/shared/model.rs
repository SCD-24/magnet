//! Shared-file records and the persistence seam (`SharedStore`, implemented by `PgStore`).

use std::fmt;

use async_trait::async_trait;

use super::SharedError;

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

/// Position in the change feed: `(updated_at_micros, id)`; the default starts at the beginning.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Cursor {
    /// Unix microseconds of the last seen change.
    pub micros: i64,
    /// Row id of the last seen change.
    pub id: String,
}

impl Cursor {
    /// Parses `<micros>.<id>`; empty is the beginning.
    pub fn parse(s: &str) -> Result<Self, SharedError> {
        if s.is_empty() {
            return Ok(Self::default());
        }
        s.split_once('.')
            .and_then(|(m, id)| {
                let micros = m.parse::<i64>().ok().filter(|m| *m >= 0)?;
                (!id.is_empty() && id.len() <= 64).then(|| Self {
                    micros,
                    id: id.to_string(),
                })
            })
            .ok_or(SharedError::Invalid("bad_cursor"))
    }

    /// The cursor just after `file`.
    #[must_use]
    pub fn after(file: &SharedFile) -> Self {
        Self {
            micros: file.updated_at_micros,
            id: file.id.clone(),
        }
    }
}

impl fmt::Display for Cursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.id.is_empty() {
            Ok(())
        } else {
            write!(f, "{}.{}", self.micros, self.id)
        }
    }
}

/// Persistence of shared-file metadata. Every call runs in one transaction scoped to
/// `user_id` (row-level security) that is serialised per user, so the quota and version checks
/// cannot race. Changes append their audit event in the same transaction.
#[async_trait]
pub trait SharedStore: Send + Sync {
    /// Fails if writing `size_bytes` at `path` would break `expected_version` or the `quota`.
    async fn check_write(
        &self,
        user_id: &str,
        path: &str,
        size_bytes: i64,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<(), SharedError>;

    /// Creates or replaces the file at `file.path`; appends `shared_file.written`.
    async fn commit(
        &self,
        caller: &Caller,
        file: &NewFile,
        expected_version: Option<i32>,
        quota: i64,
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

    /// Up to `limit` files changed after `after`, oldest first.
    async fn changes(
        &self,
        user_id: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError>;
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
