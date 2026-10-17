//! Persistence seam: the lifecycle talks to `VmStore`; `pg::PgStore` is the production
//! implementation and `memory::MemStore` the in-memory one for tests.

use std::fmt;

use async_trait::async_trait;
use tonic::Status;

use crate::driver::VmSpec;
use crate::machine::{VmKind, VmState};

/// Identifies one VM: the user's shared VM, or the isolated VM of one agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmKey {
    /// Owning user.
    pub user_id: String,
    /// Shared or isolated.
    pub kind: VmKind,
    /// Required for isolated VMs, absent for shared ones.
    pub agent_id: Option<String>,
}

/// A stored VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmRow {
    /// VM id (ULID).
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// Shared or isolated.
    pub kind: VmKind,
    /// Owning agent of an isolated VM.
    pub agent_id: Option<String>,
    /// Current lifecycle state.
    pub state: VmState,
    /// Whether the user opted agents into the shared VM.
    pub shared_enabled: bool,
    /// Image the VM boots from.
    pub image_version: String,
    /// Unix seconds of the last activity.
    pub last_active_at: i64,
    /// Optimistic-concurrency version, bumped by every state change.
    pub version: i32,
}

impl VmRow {
    /// The driver's view of this VM.
    #[must_use]
    pub fn spec(&self) -> VmSpec {
        VmSpec {
            id: self.id.clone(),
            user_id: self.user_id.clone(),
            kind: self.kind,
            agent_id: self.agent_id.clone(),
            image_version: self.image_version.clone(),
        }
    }
}

/// A VM about to be created in `Starting`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewVm {
    /// Fresh VM id (ULID).
    pub id: String,
    /// Which VM this is.
    pub key: VmKey,
    /// Image the VM boots from.
    pub image_version: String,
}

/// A VM found idle by the idle scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdleVm {
    /// VM id.
    pub id: String,
    /// Owning user, needed to open a tenant-scoped transaction.
    pub user_id: String,
}

/// One `computer.state_changed` event, as appended with every state change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateChange {
    /// The VM that changed.
    pub vm_id: String,
    /// Owning user.
    pub user_id: String,
    /// Owning agent of an isolated VM.
    pub agent_id: Option<String>,
    /// Previous state; `None` for creation.
    pub from: Option<VmState>,
    /// New state.
    pub to: VmState,
    /// Why: the transition name.
    pub reason: String,
    /// Unix seconds.
    pub at: i64,
}

/// A storage failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    /// An isolated VM was requested for an agent the caller does not own.
    AgentNotOwned,
    /// The database failed.
    Backend(String),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AgentNotOwned => f.write_str("agent_not_owned"),
            Self::Backend(e) => write!(f, "store error: {e}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<StoreError> for Status {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::AgentNotOwned => Status::permission_denied(e.to_string()),
            StoreError::Backend(_) => {
                tracing::error!(error = %e, "store failure");
                Status::internal("store failure")
            }
        }
    }
}

/// VM persistence. Every state change also appends one `computer.state_changed` event in the
/// same transaction.
#[async_trait]
pub trait VmStore: Send + Sync {
    /// The VM for `key`, if any.
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError>;

    /// A VM by id, scoped to its user.
    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError>;

    /// Inserts `new` in `Starting` (`shared_enabled` false). `Ok(None)` when a VM for the key
    /// already exists (a concurrent caller won). `AgentNotOwned` for an isolated VM whose
    /// agent the user does not own.
    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError>;

    /// Moves `row` to `to` if its stored `version` still equals `row.version`, bumping the
    /// version, refreshing `last_active_at` when `active`, and appending the event.
    /// `Ok(None)` when another writer got there first.
    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Records activity on a VM without changing its state.
    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError>;

    /// VMs in `state` whose last activity is at or before `before`, oldest first, across users.
    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError>;
}
