//! The `PrepareWorkspace` and `FinishWorkspace` handlers: a sub-agent's workspace under
//! `~/.sub-agents/<sub_agent_id>` in the agent's home, a git worktree or a plain folder.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{
    FinishWorkspaceRequest, FinishWorkspaceResponse, PrepareWorkspaceRequest,
    PrepareWorkspaceResponse,
};
use tonic::{Response, Status};

use crate::api_util;
use crate::desktop::{DesktopManager, WorkspaceError};

/// Makes the sub-agent's workspace `req` names.
pub(crate) async fn prepare_workspace(
    manager: &DesktopManager,
    req: PrepareWorkspaceRequest,
) -> Result<Response<PrepareWorkspaceResponse>, Status> {
    let PrepareWorkspaceRequest {
        agent_id,
        sub_agent_id,
        repo_path,
        base_ref,
        request_id,
    } = req;
    let made =
        manager.prepare_workspace(&agent_id, &sub_agent_id, &repo_path, &base_ref, &request_id);
    let made = made.await.map_err(|e| status_of(&e))?;
    Ok(Response::new(PrepareWorkspaceResponse {
        path: made.path,
        kind: made.kind,
        branch: made.branch,
        base_sha: made.base_sha,
    }))
}

/// Ends the sub-agent's workspace `req` names, keeping it when it holds changes.
pub(crate) async fn finish_workspace(
    manager: &DesktopManager,
    req: FinishWorkspaceRequest,
) -> Result<Response<FinishWorkspaceResponse>, Status> {
    let FinishWorkspaceRequest {
        agent_id,
        sub_agent_id,
        base_sha,
        repo_path,
    } = req;
    let ended = manager.finish_workspace(&agent_id, &sub_agent_id, &base_sha, &repo_path);
    let ended = ended.await.map_err(|e| status_of(&e))?;
    Ok(Response::new(FinishWorkspaceResponse {
        kept: ended.kept,
        head_sha: ended.head_sha,
    }))
}

/// Maps a workspace error to the `Status` the caller sees.
fn status_of(e: &WorkspaceError) -> Status {
    match e {
        WorkspaceError::Invalid(m) => Status::invalid_argument(m.clone()),
        WorkspaceError::GitFailed => Status::failed_precondition("workspace_git_failed"),
        WorkspaceError::Refused => Status::failed_precondition("workspace_refused"),
        WorkspaceError::NoGit => Status::failed_precondition("workspace_no_git"),
        WorkspaceError::TimedOut => Status::deadline_exceeded("workspace_timed_out"),
        WorkspaceError::Desktop(e) => api_util::status_of(e),
    }
}

#[cfg(test)]
mod tests {
    use tonic::Code;

    use super::*;
    use crate::error::DesktopError;

    #[test]
    fn each_workspace_error_maps_to_its_status() {
        let cases = [
            (
                WorkspaceError::Invalid("base_ref is malformed".into()),
                Code::InvalidArgument,
                "base_ref is malformed",
            ),
            (
                WorkspaceError::GitFailed,
                Code::FailedPrecondition,
                "workspace_git_failed",
            ),
            (
                WorkspaceError::Refused,
                Code::FailedPrecondition,
                "workspace_refused",
            ),
            (
                WorkspaceError::NoGit,
                Code::FailedPrecondition,
                "workspace_no_git",
            ),
            (
                WorkspaceError::TimedOut,
                Code::DeadlineExceeded,
                "workspace_timed_out",
            ),
            (
                WorkspaceError::Desktop(DesktopError::Policy("x".into())),
                Code::Internal,
                "desktop_failed",
            ),
            (
                WorkspaceError::Desktop(DesktopError::ControlHeldByUser),
                Code::FailedPrecondition,
                "control_held_by_user",
            ),
        ];
        for (error, code, message) in cases {
            let status = status_of(&error);
            assert_eq!(
                (status.code(), status.message()),
                (code, message),
                "{error:?}"
            );
        }
    }
}
