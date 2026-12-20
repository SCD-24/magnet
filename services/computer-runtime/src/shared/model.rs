use std::fmt;

use async_trait::async_trait;

use super::{ObjectStore, RoomMembership, SharedError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    pub user_id: String,
    pub vm_id: String,
    pub agent_id: String,
}

impl Caller {
    #[must_use]
    pub fn actor(&self) -> String {
        format!("agent:{}", self.agent_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedFile {
    pub id: String,
    pub path: String,
    pub object_key: String,
    pub size_bytes: i64,
    pub content_type: String,
    pub sha256: String,
    pub version: i32,
    pub updated_by: String,
    pub updated_at_micros: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewFile {
    pub path: String,
    pub sha256: String,
    pub size_bytes: i64,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub file: SharedFile,
    pub deleted: bool,
    pub seq: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Cursor {
    pub seq: i64,
}

impl Cursor {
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

#[async_trait]
pub trait SharedStore: RoomMembership + Send + Sync {
    async fn check_write(
        &self,
        user_id: &str,
        path: &str,
        size_bytes: i64,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<(), SharedError>;

    async fn commit(
        &self,
        caller: &Caller,
        file: &NewFile,
        expected_version: Option<i32>,
        quota: i64,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<SharedFile, SharedError>;

    async fn rename(
        &self,
        caller: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError>;

    async fn remove(
        &self,
        caller: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError>;

    async fn changes(
        &self,
        user_id: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<Change>, SharedError>;
}

pub fn check_version(expected: Option<i32>, current: Option<i32>) -> Result<(), SharedError> {
    match expected {
        None => Ok(()),
        Some(0) if current.is_none() => Ok(()),
        Some(v) if v > 0 && current == Some(v) => Ok(()),
        Some(_) => Err(SharedError::VersionConflict),
    }
}
