//! Caller check, error mapping and small conversions shared by the Desktop RPC handlers.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::{ExitedProgram, ProgramLogMark as PbLogMark};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Status};

use crate::api::{COMPUTER_RUNTIME_WORKLOAD, SYNC_FILESYSTEMS_TIMEOUT};
use crate::desktop::{ProgramExit, ProgramLogMark};
use crate::error::DesktopError;
use crate::host::{Cmd, Host};
use crate::shared::VmKind;

/// Refuses every workload except the Computer Runtime.
pub fn check_caller(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == COMPUTER_RUNTIME_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Authorizes `request`: only the Computer Runtime may call.
pub(crate) fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

/// Maps a provisioning error to the `Status` the caller sees.
pub(crate) fn status_of(e: &DesktopError) -> Status {
    if let DesktopError::InvalidArgument(m) = e {
        Status::invalid_argument(m.clone())
    } else if matches!(e, DesktopError::ControlHeldByUser) {
        Status::failed_precondition("control_held_by_user")
    } else if matches!(e, DesktopError::DisplayMismatch) {
        Status::failed_precondition("display_mismatch")
    } else if matches!(e, DesktopError::InstallRunning) {
        Status::failed_precondition("install_already_running")
    } else if matches!(e, DesktopError::UnattendedRefused) {
        Status::failed_precondition("unattended_refused")
    } else if matches!(e, DesktopError::UnattendedNeedsVsock) {
        Status::failed_precondition("unattended_needs_vsock")
    } else {
        tracing::error!(error = %e, "desktop provisioning failed");
        Status::internal("desktop_failed")
    }
}

/// Runs `sync` on `host` within [`SYNC_FILESYSTEMS_TIMEOUT`]: `sync_timed_out` past it,
/// `sync_failed` when it cannot run or exits non-zero.
pub(crate) async fn sync_all(host: &dyn Host) -> Result<(), Status> {
    let cmd = Cmd::new("sync", std::iter::empty::<&str>());
    let failed = match tokio::time::timeout(SYNC_FILESYSTEMS_TIMEOUT, host.run(&cmd)).await {
        Ok(Ok(out)) if out.ok() => return Ok(()),
        Ok(Ok(out)) => format!("exit status {}", out.status),
        Ok(Err(e)) => e.to_string(),
        Err(_) => {
            let timeout_s = SYNC_FILESYSTEMS_TIMEOUT.as_secs();
            tracing::warn!(timeout_s, "guest filesystem sync timed out");
            return Err(Status::deadline_exceeded("sync_timed_out"));
        }
    };
    tracing::warn!(error = %failed, "guest filesystem sync failed");
    Err(Status::internal("sync_failed"))
}

/// The wire form of a program that exited.
pub(crate) fn exited_of(exit: ProgramExit) -> ExitedProgram {
    ExitedProgram {
        name: exit.name,
        exit_status: exit.exit_status,
        result: exit.result,
    }
}

/// The wire form of a program log's metadata.
pub(crate) fn mark_of(mark: ProgramLogMark) -> PbLogMark {
    PbLogMark {
        name: mark.name,
        size: mark.size,
        mtime_ns: mark.mtime_ns,
    }
}

/// The VM kind a request names; `kind is required` when it names none.
pub(crate) fn vm_kind(kind: i32) -> Result<VmKind, Status> {
    match PbKind::try_from(kind) {
        Ok(PbKind::Shared) => Ok(VmKind::Shared),
        Ok(PbKind::Isolated) => Ok(VmKind::Isolated),
        _ => Err(Status::invalid_argument("kind is required")),
    }
}

#[cfg(test)]
mod unattended_status_tests {
    use super::*;

    #[test]
    fn an_unattended_refusal_is_failed_precondition_with_its_reason() {
        let status = status_of(&DesktopError::UnattendedRefused);
        assert_eq!(status.code(), tonic::Code::FailedPrecondition);
        assert_eq!(status.message(), "unattended_refused");
    }

    #[test]
    fn an_unattended_tcp_refusal_is_failed_precondition_with_its_reason() {
        let status = status_of(&DesktopError::UnattendedNeedsVsock);
        assert_eq!(status.code(), tonic::Code::FailedPrecondition);
        assert_eq!(status.message(), "unattended_needs_vsock");
    }
}
