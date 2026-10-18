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

/// State of a `computer.desktop` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopState {
    /// The agent's desktop is running.
    Active,
    /// The desktop is kept but not in use.
    Idle,
    /// The desktop was stopped (its user and home remain).
    Closed,
}

impl DesktopState {
    /// The value stored in `computer.desktop.state`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Idle => "idle",
            Self::Closed => "closed",
        }
    }

    /// Parses a stored value.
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

/// Whether `agent_id` may use /shared on `vm` right now: a shared VM always has the folder; an
/// isolated VM has it only while the agent's stored `shared_enabled` setting is on. The setting
/// is read live, so turning it off denies the very next call without any wake.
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

/// A stored `computer.desktop` row: one agent's desktop on one VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopRow {
    /// The VM it runs in.
    pub vm_id: String,
    /// The agent it belongs to.
    pub agent_id: String,
    /// Owning user.
    pub user_id: String,
    /// X display number, unique per VM and stable for the agent.
    pub display: i32,
    /// Current state.
    pub state: DesktopState,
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

    /// The agent's live `shared_enabled` setting (`computer.agent_settings`, the same reader as
    /// [`crate::settings::SettingsStore::get`]); `false` when the agent never saved settings.
    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    /// Records on the VM row whether it mounts the user's /shared folder, if its stored
    /// `version` still equals `row.version`, bumping the version. `Ok(None)` when another writer
    /// got there first. Appends no event: the VM's state does not change.
    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        now: i64,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Records activity on a VM without changing its state.
    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError>;

    /// Marks `agent_id`'s desktop on `vm` active, creating the row with the lowest free display
    /// (>= 1) on first use; an existing row keeps its display. `AgentNotOwned` when the user
    /// does not own the agent.
    async fn open_desktop(&self, vm: &VmRow, agent_id: &str) -> Result<DesktopRow, StoreError>;

    /// The desktop of `agent_id` on `vm`, if any.
    async fn desktop(&self, vm: &VmRow, agent_id: &str) -> Result<Option<DesktopRow>, StoreError>;

    /// Records the state of an existing desktop; a no-op when there is none.
    async fn set_desktop_state(
        &self,
        vm: &VmRow,
        agent_id: &str,
        state: DesktopState,
    ) -> Result<(), StoreError>;

    /// VMs in `state` whose last activity is at or before `before`, oldest first, across users.
    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError>;
}
