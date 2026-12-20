use std::future::Future;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    self as pb, FinishWorkspaceRequest, FinishWorkspaceResponse, MergeWorkspacesRequest,
    MergeWorkspacesResponse, PrepareWorkspaceRequest, PrepareWorkspaceResponse,
};

use super::{deadline, GrpcDesktopDriver};
use crate::driver::{DriverError, VmSpec};

pub const PREPARE_WORKSPACE_DEADLINE_S: u64 = 150;
pub const FINISH_WORKSPACE_DEADLINE_S: u64 = 150;
pub const MERGE_WORKSPACES_DEADLINE_S: u64 = 540;

const WORKSPACE_DEADLINE: &str = "vm-daemon: workspace deadline exceeded";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRequest {
    pub agent_id: String,
    pub sub_agent_id: String,
    pub repo_path: Option<String>,
    pub base_ref: String,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedWorkspace {
    pub path: String,
    pub kind: String,
    pub branch: String,
    pub base_sha: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FinishedWorkspace {
    pub kept: bool,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeBranch {
    pub sub_agent_id: String,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeRequest {
    pub agent_id: String,
    pub repo_path: String,
    pub target_branch: String,
    pub branches: Vec<MergeBranch>,
    pub request_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeTarget {
    Updated,
    Unchanged,
    Busy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeOutcome {
    Merged,
    Conflict,
    Uncommitted,
    Missing,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorkspace {
    pub sub_agent_id: String,
    pub outcome: MergeOutcome,
    pub conflict_files: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorkspaces {
    pub target: MergeTarget,
    pub head_sha: String,
    pub results: Vec<MergedWorkspace>,
}

#[async_trait]
pub trait WorkspaceDriver: Send + Sync {
    async fn prepare_workspace(
        &self,
        vm: &VmSpec,
        req: &WorkspaceRequest,
    ) -> Result<PreparedWorkspace, DriverError>;
    async fn finish_workspace(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        sub_agent_id: &str,
        repo_path: Option<&str>,
        base_sha: &str,
    ) -> Result<FinishedWorkspace, DriverError>;
    async fn merge_workspaces(
        &self,
        vm: &VmSpec,
        req: &MergeRequest,
    ) -> Result<MergedWorkspaces, DriverError>;
}

pub(super) fn daemon_refusal(s: &tonic::Status) -> DriverError {
    DriverError::new(format!("vm-daemon: {}: {}", s.code(), s.message()))
}

pub(super) async fn bounded<T>(
    secs: u64,
    late: &'static str,
    call: impl Future<Output = Result<T, DriverError>>,
) -> Result<T, DriverError> {
    deadline::within(Some(Duration::from_secs(secs)), call)
        .await
        .ok_or_else(|| DriverError::new(late))?
}

fn prepare_request(req: &WorkspaceRequest) -> PrepareWorkspaceRequest {
    PrepareWorkspaceRequest {
        agent_id: req.agent_id.clone(),
        sub_agent_id: req.sub_agent_id.clone(),
        repo_path: req.repo_path.clone().unwrap_or_default(),
        base_ref: req.base_ref.clone(),
        request_id: req.request_id.clone(),
    }
}

fn prepared_of(r: PrepareWorkspaceResponse) -> PreparedWorkspace {
    PreparedWorkspace {
        path: r.path,
        kind: r.kind,
        branch: r.branch,
        base_sha: r.base_sha,
    }
}

fn finished_of(r: FinishWorkspaceResponse) -> FinishedWorkspace {
    FinishedWorkspace {
        kept: r.kept,
        head_sha: r.head_sha,
    }
}

fn merge_request(req: &MergeRequest) -> MergeWorkspacesRequest {
    let branch = |b: &MergeBranch| pb::MergeBranch {
        sub_agent_id: b.sub_agent_id.clone(),
        head_sha: b.head_sha.clone(),
    };
    MergeWorkspacesRequest {
        agent_id: req.agent_id.clone(),
        repo_path: req.repo_path.clone(),
        target_branch: req.target_branch.clone(),
        branches: req.branches.iter().map(branch).collect(),
        request_id: req.request_id.clone(),
    }
}

fn target_of(value: i32) -> Result<MergeTarget, DriverError> {
    match pb::MergeTarget::try_from(value) {
        Ok(pb::MergeTarget::Updated) => Ok(MergeTarget::Updated),
        Ok(pb::MergeTarget::Unchanged) => Ok(MergeTarget::Unchanged),
        Ok(pb::MergeTarget::Busy) => Ok(MergeTarget::Busy),
        Ok(pb::MergeTarget::Unspecified) | Err(_) => Err(DriverError::new(format!(
            "vm-daemon: unknown merge target {value}"
        ))),
    }
}

fn outcome_of(value: i32) -> Result<MergeOutcome, DriverError> {
    match pb::MergeOutcome::try_from(value) {
        Ok(pb::MergeOutcome::Merged) => Ok(MergeOutcome::Merged),
        Ok(pb::MergeOutcome::Conflict) => Ok(MergeOutcome::Conflict),
        Ok(pb::MergeOutcome::Uncommitted) => Ok(MergeOutcome::Uncommitted),
        Ok(pb::MergeOutcome::Missing) => Ok(MergeOutcome::Missing),
        Ok(pb::MergeOutcome::Failed) => Ok(MergeOutcome::Failed),
        Ok(pb::MergeOutcome::Skipped) => Ok(MergeOutcome::Skipped),
        Ok(pb::MergeOutcome::Unspecified) | Err(_) => Err(DriverError::new(format!(
            "vm-daemon: unknown merge outcome {value}"
        ))),
    }
}

fn merged_of(r: MergeWorkspacesResponse) -> Result<MergedWorkspaces, DriverError> {
    let result = |m: pb::MergeResult| {
        Ok(MergedWorkspace {
            outcome: outcome_of(m.outcome)?,
            sub_agent_id: m.sub_agent_id,
            conflict_files: m.conflict_files,
            truncated: m.conflict_files_truncated,
        })
    };
    Ok(MergedWorkspaces {
        target: target_of(r.target)?,
        head_sha: r.head_sha,
        results: r
            .results
            .into_iter()
            .map(result)
            .collect::<Result<_, _>>()?,
    })
}

#[async_trait]
impl WorkspaceDriver for GrpcDesktopDriver {
    async fn prepare_workspace(
        &self,
        vm: &VmSpec,
        req: &WorkspaceRequest,
    ) -> Result<PreparedWorkspace, DriverError> {
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.prepare_workspace(prepare_request(req)).await;
            answer.map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(PREPARE_WORKSPACE_DEADLINE_S, WORKSPACE_DEADLINE, call).await?;
        Ok(prepared_of(answer.into_inner()))
    }

    async fn finish_workspace(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        sub_agent_id: &str,
        repo_path: Option<&str>,
        base_sha: &str,
    ) -> Result<FinishedWorkspace, DriverError> {
        let request = FinishWorkspaceRequest {
            agent_id: agent_id.to_string(),
            sub_agent_id: sub_agent_id.to_string(),
            base_sha: base_sha.to_string(),
            repo_path: repo_path.unwrap_or_default().to_string(),
        };
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.finish_workspace(request).await;
            answer.map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(FINISH_WORKSPACE_DEADLINE_S, WORKSPACE_DEADLINE, call).await?;
        Ok(finished_of(answer.into_inner()))
    }

    async fn merge_workspaces(
        &self,
        vm: &VmSpec,
        req: &MergeRequest,
    ) -> Result<MergedWorkspaces, DriverError> {
        let call = async {
            let mut client = self.client(vm).await?;
            let answer = client.merge_workspaces(merge_request(req)).await;
            answer.map_err(|s| daemon_refusal(&s))
        };
        let answer = bounded(MERGE_WORKSPACES_DEADLINE_S, WORKSPACE_DEADLINE, call).await?;
        merged_of(answer.into_inner())
    }
}
