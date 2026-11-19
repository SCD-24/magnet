//! The seam for a sub-agent's workspace in its agent's home: the daemon makes it (a git worktree
//! of a repository, else a plain folder) and ends it, keeping one that holds changes. Neither call
//! takes an action token; only the Computer Runtime may make them.

use std::future::Future;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    self as pb, FinishWorkspaceRequest, FinishWorkspaceResponse, MergeWorkspacesRequest,
    MergeWorkspacesResponse, PrepareWorkspaceRequest, PrepareWorkspaceResponse,
};

use super::{deadline, GrpcDesktopDriver};
use crate::driver::{DriverError, VmSpec};

/// How long preparing a workspace may take, dial included: the daemon bounds its own git commands
/// at 120 s, and the rest is left for its answer to travel back.
pub const PREPARE_WORKSPACE_DEADLINE_S: u64 = 150;
/// How long finishing a workspace may take, dial included: the daemon bounds its own git commands
/// at 120 s, and the rest is left for its answer to travel back.
pub const FINISH_WORKSPACE_DEADLINE_S: u64 = 150;
/// How long merging workspaces may take, dial included: the daemon starts no merge step after
/// 300 s and answers within 480 s, and the rest is left for its answer to travel back.
pub const MERGE_WORKSPACES_DEADLINE_S: u64 = 540;

/// The driver error of a workspace call that passed its deadline.
const WORKSPACE_DEADLINE: &str = "vm-daemon: workspace deadline exceeded";

/// What the daemon must make for one sub-agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRequest {
    /// The agent whose home holds the workspace (ULID).
    pub agent_id: String,
    /// The sub-agent the workspace is for (ULID).
    pub sub_agent_id: String,
    /// A `~/` path of a git repository in the agent's home; `None` makes a plain folder.
    pub repo_path: Option<String>,
    /// The ref the worktree's branch starts from.
    pub base_ref: String,
    /// Idempotency key: a repeated request answers the workspace already made.
    pub request_id: String,
}

/// The workspace the daemon made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedWorkspace {
    /// Its path in the agent's home, `~/.sub-agents/<sub_agent_id>`.
    pub path: String,
    /// `worktree` or `folder`.
    pub kind: String,
    /// The worktree's branch, `sub/<sub_agent_id>`; empty for a folder.
    pub branch: String,
    /// The commit the branch starts at; empty for a folder.
    pub base_sha: String,
}

/// How the daemon ended a workspace.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FinishedWorkspace {
    /// Whether the workspace held changes and was left in place.
    pub kept: bool,
    /// The workspace's HEAD when kept; empty otherwise.
    pub head_sha: String,
}

/// One sub-agent's branch to merge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeBranch {
    /// The sub-agent whose branch `sub/<sub_agent_id>` is merged (ULID).
    pub sub_agent_id: String,
    /// The commit stored when its workspace ended, or empty; with it a branch an earlier call
    /// already merged and removed answers [`MergeOutcome::Merged`].
    pub head_sha: String,
}

/// What the daemon must merge into a repository's branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeRequest {
    /// The agent whose home holds the repository and the workspaces (ULID).
    pub agent_id: String,
    /// A `~/` path of a git repository in the agent's home.
    pub repo_path: String,
    /// The branch merged into: a branch name, not a full ref.
    pub target_branch: String,
    /// The branches to merge, in merge order.
    pub branches: Vec<MergeBranch>,
    /// Idempotency key.
    pub request_id: String,
}

/// What a merge did to the target branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeTarget {
    /// The branch moved to the answered head.
    Updated,
    /// Nothing was merged.
    Unchanged,
    /// The branch is checked out with changes in the way; nothing was merged.
    Busy,
}

/// What a merge did with one branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeOutcome {
    /// Its commit is in the target.
    Merged,
    /// It conflicts with the target.
    Conflict,
    /// Its folder holds uncommitted changes, or its HEAD is not on its own branch.
    Uncommitted,
    /// No such branch.
    Missing,
    /// Git refused the merge for another reason.
    Failed,
    /// Not tried, or undone because the target could not be moved.
    Skipped,
}

/// The outcome of one branch of a merge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorkspace {
    /// The sub-agent whose branch this is.
    pub sub_agent_id: String,
    /// What happened to its branch.
    pub outcome: MergeOutcome,
    /// The conflicting paths when the outcome is [`MergeOutcome::Conflict`].
    pub conflict_files: Vec<String>,
    /// Whether `conflict_files` was cut short.
    pub truncated: bool,
}

/// What a merge did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorkspaces {
    /// What happened to the target branch.
    pub target: MergeTarget,
    /// The target branch's commit after the call.
    pub head_sha: String,
    /// One result per requested branch, in request order.
    pub results: Vec<MergedWorkspace>,
}

/// Makes and ends sub-agents' workspaces.
#[async_trait]
pub trait WorkspaceDriver: Send + Sync {
    /// Makes the workspace `req` names on `vm`, within [`PREPARE_WORKSPACE_DEADLINE_S`].
    /// Idempotent on `req.request_id`.
    async fn prepare_workspace(
        &self,
        vm: &VmSpec,
        req: &WorkspaceRequest,
    ) -> Result<PreparedWorkspace, DriverError>;
    /// Ends `sub_agent_id`'s workspace on `vm` within [`FINISH_WORKSPACE_DEADLINE_S`]: kept when
    /// it holds changes since `base_sha`, else removed. `repo_path` is the repository the worktree
    /// was made from; `None` for a folder. Idempotent: a workspace already gone is not kept.
    async fn finish_workspace(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        sub_agent_id: &str,
        repo_path: Option<&str>,
        base_sha: &str,
    ) -> Result<FinishedWorkspace, DriverError>;
    /// Merges the branches `req` names into its target branch on `vm` within
    /// [`MERGE_WORKSPACES_DEADLINE_S`]. Idempotent on `req.request_id`; nothing unmerged is
    /// removed.
    async fn merge_workspaces(
        &self,
        vm: &VmSpec,
        req: &MergeRequest,
    ) -> Result<MergedWorkspaces, DriverError>;
}

/// The driver error of a call the daemon refused with `s`, or that failed with it: its code and
/// message. The daemon's messages are fixed codes such as `workspace_refused`, never agent text.
pub(super) fn daemon_refusal(s: &tonic::Status) -> DriverError {
    DriverError::new(format!("vm-daemon: {}: {}", s.code(), s.message()))
}

/// Runs `call` for at most `secs` seconds, answering `late` when it passes them.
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

/// The target of the wire value `value`; an unspecified or unknown one is an error.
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

/// The outcome of the wire value `value`; an unspecified or unknown one is an error.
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
