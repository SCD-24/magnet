//! Persistence seam: the lifecycle talks to `VmStore`; `pg::PgStore` is the production
//! implementation and `memory::MemStore` the in-memory one for tests.

use async_trait::async_trait;

use crate::driver::VmSpec;
use crate::machine::{DeleteReason, VmKind, VmState};
use crate::size::VmSize;

mod agent_rows;
mod deleted;
mod error;
mod fresh_root;
mod scratch;

pub use agent_rows::{AgentRef, AgentRows, FolderBatch};
pub use deleted::VmDeleted;
pub use error::StoreError;
pub(crate) use fresh_root::{clears_root_taint, fresh_root_after, starts_cold};
pub use scratch::{ScratchClear, ScratchClearStore};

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

/// The driver operation a claim brackets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmOp {
    /// Creating the VM from its image.
    Start,
    /// Rebuilding the VM from its image.
    Reset,
    /// Resuming or restoring the VM.
    Wake,
    /// Suspending the VM in memory.
    Pause,
    /// Snapshotting the VM to disk.
    Hibernate,
    /// Moving the snapshot and workspace volume to cold storage (archive or retire).
    Archive,
    /// Destroying an agent's own VM before its row is deleted.
    Delete,
}

impl VmOp {
    /// The value stored in `computer.vm.pending_op`.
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

    /// Parses a stored value.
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

/// A claim on a VM: `op` is in flight on the driver until `until` (unix seconds). While a
/// claim is live no other caller may drive the VM; once `until` passes it is expired and may
/// be taken over or failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pending {
    /// The operation in flight.
    pub op: VmOp,
    /// Unix seconds at which the claim expires.
    pub until: i64,
}

impl Pending {
    /// Whether the claim is still live at `now`.
    #[must_use]
    pub fn live(&self, now: i64) -> bool {
        self.until > now
    }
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
    /// Image version the VM last cold-booted from (the target image, `VM_IMAGE_VERSION`, at
    /// that boot); set at creation and at every cold boot.
    pub image_version: String,
    /// Digest of the image the VM last cold-booted from ([`crate::driver::VmDriver::image_digest`]);
    /// `None` when that image had none, or the VM has not cold-booted since digests were recorded.
    pub image_digest: Option<String>,
    /// The size the VM last cold-booted at; `None` until a cold boot recorded one. A snapshot
    /// restore leaves it, as the guest keeps the size it was taken at.
    pub booted: Option<VmSize>,
    /// Whether the next cold boot must use a fresh system disk (`fresh_root_after` says when
    /// a state change sets or clears it; a Reset request also sets it).
    pub fresh_root_next: bool,
    /// Whether a root command (`exec_root`) has run on this VM since its system disk was last
    /// replaced. Set by [`VmStore::mark_root_tainted`]; cleared only by a cold boot from a fresh
    /// system disk (`clears_root_taint`). The Policy Guard injects no agent-scoped secret on a
    /// shared VM while it is set (#900).
    pub root_tainted: bool,
    /// Unix seconds of the last activity.
    pub last_active_at: i64,
    /// Unix seconds of the last state change (for a FAILED VM: when it failed).
    pub state_changed_at: i64,
    /// Optimistic-concurrency version, bumped by every state change.
    pub version: i32,
    /// The driver operation in flight, if any; the state stays at its settled value until then.
    pub pending: Option<Pending>,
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
            size: None,
            fresh_root: false,
        }
    }

    /// Since when the idle loop counts this VM as idle: a FAILED VM from its failure, any other
    /// from its last activity.
    #[must_use]
    pub fn idle_since(&self) -> i64 {
        if self.state == VmState::Failed {
            self.state_changed_at
        } else {
            self.last_active_at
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
    /// Whether the VM mounts the user's /shared folder from the start.
    pub shared_enabled: bool,
    /// Unix seconds at which the creation's `Start` claim expires.
    pub start_until: i64,
}

/// A VM found idle by the idle scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdleVm {
    /// VM id.
    pub id: String,
    /// Owning user, needed to open a tenant-scoped transaction.
    pub user_id: String,
}

/// How many VMs record one image version ([`VmStore::image_version_counts`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageVersionCount {
    /// The image version the VMs last cold-booted from.
    pub image_version: String,
    /// VMs on that version.
    pub count: i64,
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

/// VM persistence. Every state change also appends one `computer.state_changed` event in the
/// same transaction.
#[async_trait]
pub trait VmStore: AgentRows + Send + Sync {
    /// The VM for `key`, if any.
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError>;

    /// A VM by id, scoped to its user.
    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError>;

    /// Inserts `new` in `Starting` with `new.shared_enabled` and a `Start` claim until
    /// `new.start_until`. `Ok(None)` when a VM for the key already exists (a concurrent caller won). `AgentNotOwned` for an isolated VM whose
    /// agent the user does not own.
    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError>;

    /// Moves `row` to `to` if its stored `version` still equals `row.version`, bumping the
    /// version, refreshing `last_active_at` when `active`, setting the claim to `pending`
    /// (`None` clears it) and `fresh_root_next` as `fresh_root_after` says in the same write,
    /// and appending the event. `Ok(None)` when another writer got there first.
    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Sets the claim of `row` to `pending` (`None` releases it) if its stored `version` still
    /// equals `row.version`, bumping the version. The state is unchanged and no event is
    /// appended. `Ok(None)` when another writer got there first.
    async fn claim(
        &self,
        row: &VmRow,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Every VM row of `user_id`, isolated and shared, by id. The one filter is `user_id`: no
    /// other user's row is ever returned.
    async fn list_user_vms(&self, user_id: &str) -> Result<Vec<VmRow>, StoreError>;

    /// Whether `user_id` has an account erasure request the worker is running (state `running`,
    /// grace period over): the one fact that lets [`crate::lifecycle::Lifecycle::erase_user_computers`]
    /// destroy VMs. A narrow read (`computer.erasure_running`, migration 0341); `false` when
    /// there is no such request.
    async fn erasure_running(&self, user_id: &str) -> Result<bool, StoreError>;

    /// Deletes the VM `row` (an agent's own VM, or any VM of an erased account) if its stored
    /// `version` still equals `row.version`
    /// (its desktops go with it), appends one `computer.deleted` event, and for
    /// [`DeleteReason::AgentDeleted`] deletes the agent's settings row, all in one transaction.
    /// `Ok(false)` when another writer got there first: then nothing changes.
    async fn delete_vm(
        &self,
        row: &VmRow,
        reason: DeleteReason,
        now: i64,
    ) -> Result<bool, StoreError>;

    /// Deletes the agent's settings row, if any.
    async fn delete_settings(&self, user_id: &str, agent_id: &str) -> Result<(), StoreError>;

    /// The agent's live `shared_enabled` setting (`computer.agent_settings`, the same reader as
    /// [`crate::settings::SettingsStore::get`]); `false` when the agent never saved settings.
    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;

    /// Records on the VM row whether it mounts the user's /shared folder, if its stored
    /// `version` still equals `row.version` and no claim is live at `now`, bumping the version.
    /// `Ok(None)` when another writer got there first or a driver call holds the VM. Appends no
    /// event: the VM's state does not change.
    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        now: i64,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Records on the VM row the image version and digest it is about to cold-boot from, if its
    /// stored `version` still equals `row.version`, bumping the version. Written under the
    /// caller's own start or reset claim. `Ok(None)` when another writer got there first. Appends
    /// no event.
    async fn set_image(
        &self,
        row: &VmRow,
        image_version: &str,
        digest: Option<&str>,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Records on the VM row the size it just cold-booted at, if its stored `version` still equals
    /// `row.version`, bumping the version. Written under the caller's own claim. `Ok(None)` when
    /// another writer got there first. Appends no event.
    async fn set_booted_size(&self, row: &VmRow, size: VmSize)
        -> Result<Option<VmRow>, StoreError>;

    /// Records on the VM row whether its next cold boot must use a fresh system disk, if its
    /// stored `version` still equals `row.version`, bumping the version. `Ok(None)` when another
    /// writer got there first. Appends no event.
    async fn set_fresh_root_next(
        &self,
        row: &VmRow,
        fresh: bool,
    ) -> Result<Option<VmRow>, StoreError>;

    /// Marks `vm` as having run a root command: sets `root_tainted`. Keyed by id and user only,
    /// with no version check and no version bump, so it never races the writers that compare
    /// versions (none of them writes this column). Idempotent. Appends no event. An error means
    /// the taint is not recorded; the caller must then not run the root command.
    async fn mark_root_tainted(&self, vm: &VmRow) -> Result<(), StoreError>;

    /// The agents with a `computer.desktop` row on `vm`, in any desktop state.
    async fn desktop_agents(&self, vm: &VmRow) -> Result<Vec<String>, StoreError>;

    /// Records activity on a VM without changing its state, bumping its version so a racing
    /// stale-row writer loses. A no-op while a claim is held (live or expired).
    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError>;

    /// Records activity if the stored `version` still equals `row.version` and no claim is
    /// held, bumping the version. `Ok(None)` when another writer got there first or a claim
    /// is held.
    async fn mark_active(&self, row: &VmRow, now: i64) -> Result<Option<VmRow>, StoreError>;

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

    /// VMs in `state` idle since at or before `before` ([`VmRow::idle_since`]: the failure time
    /// of a FAILED VM, else the last activity), oldest first, across users.
    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError>;

    /// VMs whose claim expired at or before `now`, or that are `Starting` with no claim (started
    /// by an instance from before claims existed) and no activity since `start_before`, oldest
    /// deadline first, across users.
    async fn list_stale(
        &self,
        now: i64,
        start_before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError>;

    /// The number of VMs per image version across users, by version. Only versions and counts
    /// are read: no user ids or other row data.
    async fn image_version_counts(&self) -> Result<Vec<ImageVersionCount>, StoreError>;
}

#[cfg(test)]
mod tests;
