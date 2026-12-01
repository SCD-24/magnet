//! Errors of the desktop and `/shared` provisioning.

use std::fmt;

use crate::host::HostError;

/// Provisioning failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopError {
    /// The request named an invalid agent id or display.
    InvalidArgument(String),
    /// A command could not be run.
    Host(HostError),
    /// A command ran and exited non-zero.
    CommandFailed {
        /// The command line.
        cmd: String,
        /// Its exit status.
        status: i32,
    },
    /// The host state violates the isolation policy (for example a low uid).
    Policy(String),
    /// The user holds the input lock, so the agent's input is refused.
    ControlHeldByUser,
    /// The display is not the one of the agent's running desktop, or belongs to another agent.
    DisplayMismatch,
    /// Another `install` is running on this VM; installs are refused, never queued.
    InstallRunning,
    /// The Guard's token says no user attends the task, and the input is one that never runs
    /// unattended (`exec_root`, `install`): refused here as well as by the Guard (#860).
    UnattendedRefused,
    /// The Guard's token says no user attends the task, and the daemon runs on the tcp transport:
    /// an unattended `exec` or `start_program` there has no egress identity and a weaker fence
    /// (`AF_UNIX` stays), so unattended work runs on vsock only (#860).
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
