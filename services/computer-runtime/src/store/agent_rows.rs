use async_trait::async_trait;

use super::{DesktopRow, StoreError};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct AgentRef {
    pub user_id: String,
    pub agent_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct RoomRef {
    pub user_id: String,
    pub room_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FolderBatch {
    pub files: usize,
    pub keys: usize,
    pub skipped: usize,
}

impl FolderBatch {
    #[must_use]
    pub fn plus(self, other: Self) -> Self {
        Self {
            files: self.files + other.files,
            keys: self.keys + other.keys,
            skipped: self.skipped + other.skipped,
        }
    }
}

#[async_trait]
pub trait AgentRows: Send + Sync {
    async fn agent_desktops(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<DesktopRow>, StoreError>;

    async fn delete_desktop(&self, desktop: &DesktopRow) -> Result<bool, StoreError>;

    async fn delete_control_lock(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    async fn agent_exists(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    async fn agents_with_rows(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError>;

    async fn release_folder_batch(
        &self,
        user_id: &str,
        agent_id: &str,
        limit: i64,
    ) -> Result<FolderBatch, StoreError>;

    async fn agents_with_folders(
        &self,
        after: Option<&AgentRef>,
        limit: i64,
    ) -> Result<Vec<AgentRef>, StoreError>;

    async fn room_exists(&self, user_id: &str, room_id: &str) -> Result<bool, StoreError>;

    async fn rooms_with_folders(
        &self,
        after: Option<&RoomRef>,
        limit: i64,
    ) -> Result<Vec<RoomRef>, StoreError>;

    async fn release_room_folder_batch(
        &self,
        user_id: &str,
        room_id: &str,
        limit: i64,
    ) -> Result<FolderBatch, StoreError>;

    async fn users_with_expired_tmp(
        &self,
        cutoff_secs: i64,
        after_user: Option<&str>,
        limit: i64,
    ) -> Result<Vec<String>, StoreError>;

    async fn expire_tmp_batch(
        &self,
        user_id: &str,
        cutoff_secs: i64,
        limit: i64,
    ) -> Result<FolderBatch, StoreError>;
}
