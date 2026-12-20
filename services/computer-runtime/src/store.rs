use async_trait::async_trait;

use crate::driver::VmSpec;
use crate::machine::{DeleteReason, VmKind, VmState};
use crate::size::VmSize;

mod agent_rows;
mod deleted;
mod error;
mod fresh_root;
mod scratch;

pub use agent_rows::{AgentRef, AgentRows, FolderBatch, RoomRef};
pub use deleted::VmDeleted;
pub use error::StoreError;
pub(crate) use fresh_root::{clears_root_taint, fresh_root_after, starts_cold};
pub use scratch::{ScratchClear, ScratchClearStore};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmKey {
    pub user_id: String,
    pub kind: VmKind,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmOp {
    Start,
    Reset,
    Wake,
    Pause,
    Hibernate,
    Archive,
    Delete,
}

impl VmOp {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Reset => "reset",
            Self::Wake => "wake",
            Self::Pause => "pause",
            Self::Hibernate => "hibernate",
            Self::Archive => "archive",
            Self::Delete => "delete",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "start" => Self::Start,
            "reset" => Self::Reset,
            "wake" => Self::Wake,
            "pause" => Self::Pause,
            "hibernate" => Self::Hibernate,
            "archive" => Self::Archive,
            "delete" => Self::Delete,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pending {
    pub op: VmOp,
    pub until: i64,
}

impl Pending {
    #[must_use]
    pub fn live(&self, now: i64) -> bool {
        self.until > now
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmRow {
    pub id: String,
    pub user_id: String,
    pub kind: VmKind,
    pub agent_id: Option<String>,
    pub state: VmState,
    pub shared_enabled: bool,
    pub image_version: String,
    pub image_digest: Option<String>,
    pub booted: Option<VmSize>,
    pub fresh_root_next: bool,
    pub root_tainted: bool,
    pub last_active_at: i64,
    pub state_changed_at: i64,
    pub version: i32,
    pub pending: Option<Pending>,
}

impl VmRow {
    #[must_use]
    pub fn spec(&self) -> VmSpec {
        VmSpec {
            id: self.id.clone(),
            user_id: self.user_id.clone(),
            kind: self.kind,
            agent_id: self.agent_id.clone(),
            image_version: self.image_version.clone(),
            size: None,
            fresh_root: false,
        }
    }

    #[must_use]
    pub fn idle_since(&self) -> i64 {
        if self.state == VmState::Failed {
            self.state_changed_at
        } else {
            self.last_active_at
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopState {
    Active,
    Idle,
    Closed,
}

impl DesktopState {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Idle => "idle",
            Self::Closed => "closed",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "active" => Some(Self::Active),
            "idle" => Some(Self::Idle),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }
}

pub async fn shared_access(
    store: &dyn VmStore,
    vm: &VmRow,
    agent_id: &str,
) -> Result<bool, StoreError> {
    match vm.kind {
        VmKind::Shared => Ok(true),
        VmKind::Isolated => store.shared_setting(&vm.user_id, agent_id).await,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopRow {
    pub vm_id: String,
    pub agent_id: String,
    pub user_id: String,
    pub display: i32,
    pub state: DesktopState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewVm {
    pub id: String,
    pub key: VmKey,
    pub image_version: String,
    pub shared_enabled: bool,
    pub start_until: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdleVm {
    pub id: String,
    pub user_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageVersionCount {
    pub image_version: String,
    pub count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateChange {
    pub vm_id: String,
    pub user_id: String,
    pub agent_id: Option<String>,
    pub from: Option<VmState>,
    pub to: VmState,
    pub reason: String,
    pub at: i64,
}

#[async_trait]
pub trait VmStore: AgentRows + Send + Sync {
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError>;

    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError>;

    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError>;

    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError>;

    async fn claim(
        &self,
        row: &VmRow,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError>;

    async fn list_user_vms(&self, user_id: &str) -> Result<Vec<VmRow>, StoreError>;

    async fn erasure_running(&self, user_id: &str) -> Result<bool, StoreError>;

    async fn delete_vm(
        &self,
        row: &VmRow,
        reason: DeleteReason,
        now: i64,
    ) -> Result<bool, StoreError>;

    async fn delete_settings(&self, user_id: &str, agent_id: &str) -> Result<(), StoreError>;

    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        now: i64,
    ) -> Result<Option<VmRow>, StoreError>;

    async fn set_image(
        &self,
        row: &VmRow,
        image_version: &str,
        digest: Option<&str>,
    ) -> Result<Option<VmRow>, StoreError>;

    async fn set_booted_size(&self, row: &VmRow, size: VmSize)
        -> Result<Option<VmRow>, StoreError>;

    async fn set_fresh_root_next(
        &self,
        row: &VmRow,
        fresh: bool,
    ) -> Result<Option<VmRow>, StoreError>;

    async fn mark_root_tainted(&self, vm: &VmRow) -> Result<(), StoreError>;

    async fn desktop_agents(&self, vm: &VmRow) -> Result<Vec<String>, StoreError>;

    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError>;

    async fn mark_active(&self, row: &VmRow, now: i64) -> Result<Option<VmRow>, StoreError>;

    async fn open_desktop(&self, vm: &VmRow, agent_id: &str) -> Result<DesktopRow, StoreError>;

    async fn desktop(&self, vm: &VmRow, agent_id: &str) -> Result<Option<DesktopRow>, StoreError>;

    async fn set_desktop_state(
        &self,
        vm: &VmRow,
        agent_id: &str,
        state: DesktopState,
    ) -> Result<(), StoreError>;

    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError>;

    async fn list_stale(
        &self,
        now: i64,
        start_before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError>;

    async fn image_version_counts(&self) -> Result<Vec<ImageVersionCount>, StoreError>;
}

#[cfg(test)]
mod tests;
