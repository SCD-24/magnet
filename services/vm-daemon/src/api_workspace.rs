//! The `PrepareWorkspace`, `FinishWorkspace` and `MergeWorkspaces` handlers: a sub-agent's
//! workspace under `~/.sub-agents/<sub_agent_id>` in the agent's home, a git worktree or a plain
//! folder, and the merge of the sub-agents' branches into a target branch.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{
    FinishWorkspaceRequest, FinishWorkspaceResponse, MergeOutcome, MergeResult, MergeTarget,
    MergeWorkspacesRequest, MergeWorkspacesResponse, PrepareWorkspaceRequest,
    PrepareWorkspaceResponse,
};
use tonic::{Response, Status};

use crate::api_util;
use crate::desktop::{
    BranchOutcome, BranchResult, DesktopManager, MergedWorkspaces, TargetOutcome, WorkspaceError,
};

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

/// Merges the sub-agents' branches `req` names into its target branch, in the order given.
pub(crate) async fn merge_workspaces(
    manager: &DesktopManager,
    req: MergeWorkspacesRequest,
) -> Result<Response<MergeWorkspacesResponse>, Status> {
    let MergeWorkspacesRequest {
        agent_id,
        repo_path,
        target_branch,
        branches,
        request_id,
    } = req;
    let branches: Vec<(String, String)> = branches
        .into_iter()
        .map(|b| (b.sub_agent_id, b.head_sha))
        .collect();
    let merged = manager.merge_workspaces(
        &agent_id,
        &repo_path,
        &target_branch,
        &branches,
        &request_id,
    );
    let merged = merged.await.map_err(|e| status_of(&e))?;
    Ok(Response::new(response_of(merged)))
}

/// The answer of a merge as the response the caller sees.
fn response_of(merged: MergedWorkspaces) -> MergeWorkspacesResponse {
    let target = match merged.target {
        TargetOutcome::Updated => MergeTarget::Updated,
        TargetOutcome::Unchanged => MergeTarget::Unchanged,
        TargetOutcome::Busy => MergeTarget::Busy,
    };
    MergeWorkspacesResponse {
        target: target.into(),
        head_sha: merged.head_sha,
        results: merged.results.into_iter().map(result_of).collect(),
    }
}

/// The result of one branch as the response holds it.
fn result_of(result: BranchResult) -> MergeResult {
    let outcome = match result.outcome {
        BranchOutcome::Merged => MergeOutcome::Merged,
        BranchOutcome::Conflict => MergeOutcome::Conflict,
        BranchOutcome::Uncommitted => MergeOutcome::Uncommitted,
        BranchOutcome::Missing => MergeOutcome::Missing,
        BranchOutcome::Failed => MergeOutcome::Failed,
        BranchOutcome::Skipped => MergeOutcome::Skipped,
    };
    MergeResult {
        sub_agent_id: result.sub_agent_id,
        outcome: outcome.into(),
        conflict_files: result.conflict_files,
        conflict_files_truncated: result.conflict_files_truncated,
    }
}

/// Maps a workspace error to the `Status` the caller sees.
fn status_of(e: &WorkspaceError) -> Status {
    match e {
        WorkspaceError::Invalid(m) => Status::invalid_argument(m.clone()),
        WorkspaceError::GitFailed => Status::failed_precondition("workspace_git_failed"),
        WorkspaceError::Refused => Status::failed_precondition("workspace_refused"),
        WorkspaceError::NoGit => Status::failed_precondition("workspace_no_git"),
        WorkspaceError::TimedOut => Status::deadline_exceeded("workspace_timed_out"),
        WorkspaceError::TargetMissing => Status::failed_precondition("workspace_target_missing"),
        WorkspaceError::Limit(code) => Status::failed_precondition(*code),
        WorkspaceError::Desktop(e) => api_util::status_of(e),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tonic::Code;

    use super::*;
    use crate::desktop::DesktopConfig;
    use crate::error::DesktopError;
    use crate::host::FakeHost;

    #[tokio::test]
    async fn merge_workspaces_refuses_a_malformed_request_through_the_manager() {
        let manager = DesktopManager::new(Arc::new(FakeHost::new()), DesktopConfig::default());
        let status = merge_workspaces(&manager, MergeWorkspacesRequest::default())
            .await
            .unwrap_err();
        assert_eq!(status.code(), Code::InvalidArgument);
    }

    #[test]
    fn each_target_and_outcome_of_a_merge_maps_to_its_response_value() {
        let targets = [
            (TargetOutcome::Updated, MergeTarget::Updated),
            (TargetOutcome::Unchanged, MergeTarget::Unchanged),
            (TargetOutcome::Busy, MergeTarget::Busy),
        ];
        let outcomes = [
            (BranchOutcome::Merged, MergeOutcome::Merged),
            (BranchOutcome::Conflict, MergeOutcome::Conflict),
            (BranchOutcome::Uncommitted, MergeOutcome::Uncommitted),
            (BranchOutcome::Missing, MergeOutcome::Missing),
            (BranchOutcome::Failed, MergeOutcome::Failed),
            (BranchOutcome::Skipped, MergeOutcome::Skipped),
        ];
        let result = |outcome| BranchResult {
            sub_agent_id: "sub".into(),
            outcome,
            conflict_files: vec!["a.txt".into()],
            conflict_files_truncated: true,
        };
        for (target, sent) in targets {
            let merged = MergedWorkspaces {
                target,
                head_sha: "abc".into(),
                results: outcomes
                    .iter()
                    .map(|(outcome, _)| result(*outcome))
                    .collect(),
            };
            let response = response_of(merged);
            assert_eq!(
                (response.target(), response.head_sha.as_str()),
                (sent, "abc")
            );
            let sent: Vec<MergeOutcome> =
                response.results.iter().map(MergeResult::outcome).collect();
            assert!(sent.iter().eq(outcomes.iter().map(|(_, sent)| sent)));
            let first = &response.results[0];
            assert_eq!(
                (first.sub_agent_id.as_str(), &first.conflict_files[..]),
                ("sub", &["a.txt".to_string()][..])
            );
            assert!(first.conflict_files_truncated);
        }
    }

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
                WorkspaceError::TargetMissing,
                Code::FailedPrecondition,
                "workspace_target_missing",
            ),
            (
                WorkspaceError::Limit("repo_grafts"),
                Code::FailedPrecondition,
                "repo_grafts",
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
