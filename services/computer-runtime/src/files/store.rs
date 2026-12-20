use async_trait::async_trait;

use super::AttachmentSource;
use crate::shared::{Caller, RoomMembership, SharedError, SharedFile};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileWrite {
    pub path: String,
    pub folder: String,
    pub object_key: String,
    pub sha256: String,
    pub size_bytes: i64,
    pub content_type: String,
    pub expected_version: Option<i32>,
    pub folder_quota: i64,
    pub user_quota: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    pub file: SharedFile,
    pub created: bool,
    pub discard: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileMove {
    pub from: String,
    pub to: String,
    pub to_folder: String,
    pub expected_version: Option<i32>,
    pub folder_quota: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Removed {
    pub file: SharedFile,
    pub discard: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderRemoved {
    pub deleted_count: usize,
    pub has_more: bool,
    pub discard: Vec<String>,
}

#[async_trait]
pub trait FileStore: AttachmentSource + RoomMembership + Send + Sync {
    async fn get(&self, user_id: &str, path: &str) -> Result<Option<SharedFile>, SharedError>;

    async fn list(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError>;

    async fn write(&self, agent: &Caller, write: &FileWrite) -> Result<Written, SharedError>;

    async fn remove(
        &self,
        agent: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Removed, SharedError>;

    async fn move_file(&self, agent: &Caller, mv: &FileMove) -> Result<SharedFile, SharedError>;

    async fn remove_prefix(
        &self,
        agent: &Caller,
        prefix: &str,
        limit: i64,
    ) -> Result<FolderRemoved, SharedError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileLimits {
    pub agent_quota: i64,
    pub user_quota: i64,
}
