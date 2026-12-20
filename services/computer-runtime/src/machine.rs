use std::fmt;

use guard_proto::computer::v1 as pb;
use tonic::Status;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmState {
    Starting,
    Running,
    Paused,
    Hibernated,
    Archived,
    Failed,
}

impl VmState {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmKind {
    Shared,
    Isolated,
}

impl VmKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Isolated => "isolated",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "shared" => Some(Self::Shared),
            "isolated" => Some(Self::Isolated),
            _ => None,
        }
    }

    #[must_use]
    pub fn to_proto(self) -> pb::VmKind {
        match self {
            Self::Shared => pb::VmKind::Shared,
            Self::Isolated => pb::VmKind::Isolated,
        }
    }

    #[must_use]
    pub fn from_proto(v: i32) -> Option<Self> {
        match pb::VmKind::try_from(v).ok()? {
            pb::VmKind::Shared => Some(Self::Shared),
            pb::VmKind::Isolated => Some(Self::Isolated),
            pb::VmKind::Unspecified => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteReason {
    Unused,
    AgentDeleted,
    AccountErased,
}

impl DeleteReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unused => "unused",
            Self::AgentDeleted => "agent_deleted",
            Self::AccountErased => "account_erased",
        }
    }

    #[must_use]
    pub fn from_proto(v: i32) -> Option<Self> {
        match pb::DeleteOwnComputerReason::try_from(v).ok()? {
            pb::DeleteOwnComputerReason::Unused => Some(Self::Unused),
            pb::DeleteOwnComputerReason::AgentDeleted => Some(Self::AgentDeleted),
            pb::DeleteOwnComputerReason::Unspecified => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transition {
    Create,
    Started,
    Pause,
    Hibernate,
    Wake,
    Fail,
    Reset,
    Archive,
    Retire,
}

impl Transition {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IllegalTransition {
    pub from: Option<VmState>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestorePath {
    None,
    Resume,
    Restore,
    Cold,
}

impl RestorePath {
    #[must_use]
    pub fn of(state: Option<VmState>) -> Self {
        match state {
            Some(VmState::Running) => Self::None,
            Some(VmState::Paused) => Self::Resume,
            Some(VmState::Hibernated) => Self::Restore,
            Some(VmState::Starting | VmState::Archived | VmState::Failed) | None => Self::Cold,
        }
    }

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
