use std::fmt;

use crate::host::HostError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopError {
    InvalidArgument(String),
    Host(HostError),
    CommandFailed { cmd: String, status: i32 },
    Policy(String),
    ControlHeldByUser,
    DisplayMismatch,
    InstallRunning,
    UnattendedRefused,
    UnattendedNeedsVsock,
}

impl fmt::Display for DesktopError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidArgument(m) => write!(f, "invalid argument: {m}"),
            Self::Host(e) => e.fmt(f),
            Self::CommandFailed { cmd, status } => write!(f, "`{cmd}` exited with {status}"),
            Self::Policy(m) => write!(f, "policy violation: {m}"),
            Self::ControlHeldByUser => f.write_str("control_held_by_user"),
            Self::DisplayMismatch => f.write_str("display_mismatch"),
            Self::InstallRunning => f.write_str("install_already_running"),
            Self::UnattendedRefused => f.write_str("unattended_refused"),
            Self::UnattendedNeedsVsock => f.write_str("unattended_needs_vsock"),
        }
    }
}

impl std::error::Error for DesktopError {}

impl From<HostError> for DesktopError {
    fn from(e: HostError) -> Self {
        Self::Host(e)
    }
}
