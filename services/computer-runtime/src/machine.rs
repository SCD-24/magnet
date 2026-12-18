//! The VM lifecycle state machine. Pure: no I/O, so every edge is unit-testable.
//!
//! ```text
//! none -> starting -> running <-> paused -> hibernated -> archived
//!                        |   \______________/   |
//!                        v   (wake)             |
//!                      failed          hibernated -> running (restore)
//! archived -> running (wake: restore from cold storage)
//! failed -> archived (retire: left alone for a long time; stops the VMM, archives the volume)
//! any -> starting (reset, keeps /shared)
//! ```

use std::fmt;

use guard_proto::computer::v1 as pb;
use tonic::Status;

/// Lifecycle state of a VM. A VM that was never started has no state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmState {
    /// Being created or rebuilt from its image.
    Starting,
    /// Up and serving.
    Running,
    /// Suspended in memory after a short idle period.
    Paused,
    /// Snapshotted to disk after a longer idle period.
    Hibernated,
    /// Snapshot moved to cold storage after a very long idle period.
    Archived,
    /// Start or run failed; recover with reset.
    Failed,
}

impl VmState {
    /// The value stored in `computer.vm.state`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Hibernated => "hibernated",
            Self::Archived => "archived",
            Self::Failed => "failed",
        }
    }

    /// Parses a stored state value.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "starting" => Self::Starting,
            "running" => Self::Running,
            "paused" => Self::Paused,
            "hibernated" => Self::Hibernated,
            "archived" => Self::Archived,
            "failed" => Self::Failed,
            _ => return None,
        })
    }

    /// The protobuf enum value.
    #[must_use]
    pub fn to_proto(self) -> pb::VmState {
        match self {
            Self::Starting => pb::VmState::Starting,
            Self::Running => pb::VmState::Running,
            Self::Paused => pb::VmState::Paused,
            Self::Hibernated => pb::VmState::Hibernated,
            Self::Archived => pb::VmState::Archived,
            Self::Failed => pb::VmState::Failed,
        }
    }
}

impl fmt::Display for VmState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Which VM a user owns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmKind {
    /// The user's one shared VM.
    Shared,
    /// One isolated VM per agent.
    Isolated,
}

impl VmKind {
    /// The value stored in `computer.vm.kind`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Isolated => "isolated",
        }
    }

    /// Parses a stored kind value.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "shared" => Some(Self::Shared),
            "isolated" => Some(Self::Isolated),
            _ => None,
        }
    }

    /// The protobuf enum value.
    #[must_use]
    pub fn to_proto(self) -> pb::VmKind {
        match self {
            Self::Shared => pb::VmKind::Shared,
            Self::Isolated => pb::VmKind::Isolated,
        }
    }

    /// Maps a protobuf enum value; `None` for unspecified or unknown values.
    #[must_use]
    pub fn from_proto(v: i32) -> Option<Self> {
        match pb::VmKind::try_from(v).ok()? {
            pb::VmKind::Shared => Some(Self::Shared),
            pb::VmKind::Isolated => Some(Self::Isolated),
            pb::VmKind::Unspecified => None,
        }
    }
}

/// Why an agent's own (isolated) VM is deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteReason {
    /// The agent no longer uses an isolated VM.
    Unused,
    /// The agent itself is being deleted; its settings go too.
    AgentDeleted,
    /// The user's account is being erased ([`crate::lifecycle::Lifecycle::erase_user_computers`]):
    /// every VM of the user, isolated or shared. Never sent by a caller: no wire value maps to it.
    AccountErased,
}

impl DeleteReason {
    /// The value recorded in the `computer.deleted` event.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unused => "unused",
            Self::AgentDeleted => "agent_deleted",
            Self::AccountErased => "account_erased",
        }
    }

    /// Maps a protobuf enum value; `None` for unspecified or unknown values (and for
    /// [`Self::AccountErased`], which no request can name).
    #[must_use]
    pub fn from_proto(v: i32) -> Option<Self> {
        match pb::DeleteOwnComputerReason::try_from(v).ok()? {
            pb::DeleteOwnComputerReason::Unused => Some(Self::Unused),
            pb::DeleteOwnComputerReason::AgentDeleted => Some(Self::AgentDeleted),
            pb::DeleteOwnComputerReason::Unspecified => None,
        }
    }
}

/// An edge of the state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transition {
    /// none -> starting.
    Create,
    /// starting -> running.
    Started,
    /// running -> paused (idle).
    Pause,
    /// paused -> hibernated (idle).
    Hibernate,
    /// paused|hibernated|archived -> running (archived restores from cold storage).
    Wake,
    /// starting|running|paused|hibernated -> failed.
    Fail,
    /// any -> starting; the /shared volume is kept.
    Reset,
    /// hibernated -> archived (idle for a long time).
    Archive,
    /// failed -> archived (a failed VM left alone for a long time; stops the VMM, then archives).
    Retire,
}

impl Transition {
    /// Short name used in events and logs.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Started => "started",
            Self::Pause => "pause",
            Self::Hibernate => "hibernate",
            Self::Wake => "wake",
            Self::Fail => "fail",
            Self::Reset => "reset",
            Self::Archive => "archive",
            Self::Retire => "retire",
        }
    }
}

/// The transition is not an edge of the state machine from the current state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IllegalTransition {
    /// Current state; `None` when the VM does not exist.
    pub from: Option<VmState>,
    /// The refused transition.
    pub transition: Transition,
}

impl fmt::Display for IllegalTransition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let from = self.from.map_or("none", VmState::as_str);
        write!(
            f,
            "illegal transition: cannot {} from {from}",
            self.transition.as_str()
        )
    }
}

impl std::error::Error for IllegalTransition {}

impl From<IllegalTransition> for Status {
    fn from(e: IllegalTransition) -> Self {
        Status::failed_precondition(e.to_string())
    }
}

/// The state reached by applying `t` in `from` (`None` = the VM does not exist).
pub fn next(from: Option<VmState>, t: Transition) -> Result<VmState, IllegalTransition> {
    use VmState::{Archived, Failed, Hibernated, Paused, Running, Starting};
    let to = match (from, t) {
        (None, Transition::Create) | (Some(_), Transition::Reset) => Starting,
        (Some(Starting), Transition::Started)
        | (Some(Paused | Hibernated | Archived), Transition::Wake) => Running,
        (Some(Running), Transition::Pause) => Paused,
        (Some(Paused), Transition::Hibernate) => Hibernated,
        (Some(Starting | Running | Paused | Hibernated), Transition::Fail) => Failed,
        (Some(Hibernated), Transition::Archive) | (Some(Failed), Transition::Retire) => Archived,
        _ => {
            return Err(IllegalTransition {
                from,
                transition: t,
            })
        }
    };
    Ok(to)
}

/// How a VM gets back to RUNNING; drives the ETA reported by `GetStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestorePath {
    /// Already running.
    None,
    /// Resume from paused.
    Resume,
    /// Restore a hibernated snapshot.
    Restore,
    /// Start from the image (no VM, starting, archived or failed).
    Cold,
}

impl RestorePath {
    /// The restore path for a VM in `state` (`None` = no VM).
    #[must_use]
    pub fn of(state: Option<VmState>) -> Self {
        match state {
            Some(VmState::Running) => Self::None,
            Some(VmState::Paused) => Self::Resume,
            Some(VmState::Hibernated) => Self::Restore,
            Some(VmState::Starting | VmState::Archived | VmState::Failed) | None => Self::Cold,
        }
    }

    /// The protobuf enum value.
    #[must_use]
    pub fn to_proto(self) -> pb::RestorePath {
        match self {
            Self::None => pb::RestorePath::None,
            Self::Resume => pb::RestorePath::Resume,
            Self::Restore => pb::RestorePath::Restore,
            Self::Cold => pb::RestorePath::Cold,
        }
    }
}
