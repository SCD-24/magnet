use std::collections::HashSet;

use guard_proto::computer::v1::{
    FinishSubAgentWorkspaceRequest, FinishSubAgentWorkspaceResponse,
    MergeSubAgentWorkspacesRequest, MergeSubAgentWorkspacesResponse,
    PrepareSubAgentWorkspaceRequest, PrepareSubAgentWorkspaceResponse, SubAgentMergeBranch,
    SubAgentMergeOutcome, SubAgentMergeResult, SubAgentMergeTarget,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_agent_runtime, ids, is_ulid};
use super::ComputerService;
use crate::desktop::{
    MergeBranch, MergeOutcome, MergeRequest, MergeTarget, MergedWorkspace, MergedWorkspaces,
    WorkspaceRequest,
};

const MAX_REQUEST_ID_CHARS: usize = 64;
const MAX_MERGE_BRANCHES: usize = 16;
const HOME_PREFIX: &str = "~/";

fn sub_agent_id(id: &str) -> Result<(), Status> {
    if !is_ulid(id) {
        return Err(Status::invalid_argument("sub_agent_id must be a ULID"));
    }
    Ok(())
}

fn request_id(id: &str) -> Result<(), Status> {
    let allowed = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    if id.is_empty() || id.len() > MAX_REQUEST_ID_CHARS || !id.bytes().all(allowed) {
        return Err(Status::invalid_argument(
            "request_id must be 1 to 64 characters of [A-Za-z0-9_-]",
        ));
    }
    Ok(())
}

fn repo_path(path: &str, required: bool) -> Result<(), Status> {
    if path.is_empty() && required {
        return Err(Status::invalid_argument("repo_path must not be empty"));
    }
    if !path.is_empty() && !path.starts_with(HOME_PREFIX) {
        return Err(Status::invalid_argument("repo_path must start with ~/"));
    }
    Ok(())
}

fn sha(field: &'static str, sha: &str) -> Result<(), Status> {
    let hex = matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit());
    if !sha.is_empty() && !hex {
        return Err(Status::invalid_argument(format!(
            "{field} must be empty or 40 or 64 hex characters"
        )));
    }
    Ok(())
}

fn branches(branches: &[SubAgentMergeBranch]) -> Result<(), Status> {
    if branches.is_empty() || branches.len() > MAX_MERGE_BRANCHES {
        return Err(Status::invalid_argument("branches must hold 1 to 16"));
    }
    let mut seen = HashSet::new();
    for branch in branches {
        sub_agent_id(&branch.sub_agent_id)?;
        sha("head_sha", &branch.head_sha)?;
        if !seen.insert(branch.sub_agent_id.as_str()) {
            return Err(Status::invalid_argument(
                "branches must not repeat a sub_agent_id",
            ));
        }
    }
    Ok(())
}

fn optional(path: String) -> Option<String> {
    (!path.is_empty()).then_some(path)
}

fn target_of(target: MergeTarget) -> SubAgentMergeTarget {
    match target {
        MergeTarget::Updated => SubAgentMergeTarget::Updated,
        MergeTarget::Unchanged => SubAgentMergeTarget::Unchanged,
        MergeTarget::Busy => SubAgentMergeTarget::Busy,
    }
}

fn outcome_of(outcome: MergeOutcome) -> SubAgentMergeOutcome {
    match outcome {
        MergeOutcome::Merged => SubAgentMergeOutcome::Merged,
        MergeOutcome::Conflict => SubAgentMergeOutcome::Conflict,
        MergeOutcome::Uncommitted => SubAgentMergeOutcome::Uncommitted,
        MergeOutcome::Missing => SubAgentMergeOutcome::Missing,
        MergeOutcome::Failed => SubAgentMergeOutcome::Failed,
        MergeOutcome::Skipped => SubAgentMergeOutcome::Skipped,
    }
}

fn result_of(merged: MergedWorkspace) -> SubAgentMergeResult {
    SubAgentMergeResult {
        sub_agent_id: merged.sub_agent_id,
        outcome: outcome_of(merged.outcome) as i32,
        conflict_files: merged.conflict_files,
        conflict_files_truncated: merged.truncated,
    }
}

fn merged_of(merged: MergedWorkspaces) -> MergeSubAgentWorkspacesResponse {
    MergeSubAgentWorkspacesResponse {
        target: target_of(merged.target) as i32,
        head_sha: merged.head_sha,
        results: merged.results.into_iter().map(result_of).collect(),
    }
}

fn merge_request(r: MergeSubAgentWorkspacesRequest) -> MergeRequest {
    let branch = |b: SubAgentMergeBranch| MergeBranch {
        sub_agent_id: b.sub_agent_id,
        head_sha: b.head_sha,
    };
    MergeRequest {
        agent_id: r.agent_id,
        repo_path: r.repo_path,
        target_branch: r.target_branch,
        branches: r.branches.into_iter().map(branch).collect(),
        request_id: r.request_id,
    }
}

impl ComputerService {
    pub(super) async fn prepare_sub_agent_workspace_of(
        &self,
        request: Request<PrepareSubAgentWorkspaceRequest>,
    ) -> Result<Response<PrepareSubAgentWorkspaceResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        sub_agent_id(&r.sub_agent_id)?;
        request_id(&r.request_id)?;
        repo_path(&r.repo_path, false)?;
        let req = WorkspaceRequest {
            agent_id: r.agent_id,
            sub_agent_id: r.sub_agent_id,
            repo_path: optional(r.repo_path),
            base_ref: r.base_ref,
            request_id: r.request_id,
        };
        let made = self.lifecycle.prepare_sub_agent_workspace(&r.user_id, &req);
        let made = made.await?;
        Ok(Response::new(PrepareSubAgentWorkspaceResponse {
            path: made.path,
            kind: made.kind,
            branch: made.branch,
            base_sha: made.base_sha,
        }))
    }

    pub(super) async fn finish_sub_agent_workspace_of(
        &self,
        request: Request<FinishSubAgentWorkspaceRequest>,
    ) -> Result<Response<FinishSubAgentWorkspaceResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        sub_agent_id(&r.sub_agent_id)?;
        repo_path(&r.repo_path, false)?;
        sha("base_sha", &r.base_sha)?;
        let repo = optional(r.repo_path);
        let finished = self.lifecycle.finish_sub_agent_workspace(
            &r.user_id,
            &r.agent_id,
            &r.sub_agent_id,
            repo.as_deref(),
            &r.base_sha,
        );
        let finished = finished.await?;
        Ok(Response::new(FinishSubAgentWorkspaceResponse {
            kept: finished.kept,
            head_sha: finished.head_sha,
        }))
    }

    pub(super) async fn merge_sub_agent_workspaces_of(
        &self,
        request: Request<MergeSubAgentWorkspacesRequest>,
    ) -> Result<Response<MergeSubAgentWorkspacesResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        request_id(&r.request_id)?;
        repo_path(&r.repo_path, true)?;
        if r.target_branch.is_empty() {
            return Err(Status::invalid_argument("target_branch must not be empty"));
        }
        branches(&r.branches)?;
        let user_id = r.user_id.clone();
        let req = merge_request(r);
        let merged = self.lifecycle.merge_sub_agent_workspaces(&user_id, &req);
        Ok(Response::new(merged_of(merged.await?)))
    }
}
