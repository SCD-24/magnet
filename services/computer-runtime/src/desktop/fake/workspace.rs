//! The fake daemon's sub-agent workspace seam.

use std::collections::HashMap;
use std::time::Duration;

use async_trait::async_trait;

use super::super::{
    FinishedWorkspace, MergeBranch, MergeOutcome, MergeRequest, MergeTarget, MergedWorkspace,
    MergedWorkspaces, PreparedWorkspace, WorkspaceDriver, WorkspaceRequest,
};
use super::FakeDesktopDriver;
use crate::driver::{DriverError, VmSpec};

/// One recorded workspace call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceCall {
    /// A `prepare_workspace`.
    Prepare {
        /// The VM the call was for.
        vm_id: String,
        /// What it asked for.
        request: WorkspaceRequest,
    },
    /// A `finish_workspace`.
    Finish {
        /// The VM the call was for.
        vm_id: String,
        /// The agent whose home holds the workspace.
        agent_id: String,
        /// The sub-agent whose workspace ends.
        sub_agent_id: String,
        /// The repository the worktree was made from; `None` for a folder.
        repo_path: Option<String>,
        /// The commit the workspace started at.
        base_sha: String,
    },
    /// A `merge_workspaces`.
    Merge {
        /// The VM the call was for.
        vm_id: String,
        /// What it asked for.
        request: MergeRequest,
    },
}

/// What the fake workspace seam answers and what it saw.
#[derive(Debug, Default)]
pub(super) struct FakeWorkspaces {
    /// The workspace each request id made, so a repeat answers it again.
    prepared: HashMap<String, PreparedWorkspace>,
    /// What every later finish answers; not kept when unset.
    finish: FinishedWorkspace,
    /// What every later merge answers; every branch merged when unset.
    merged: Option<MergedWorkspaces>,
    /// How long every later merge waits after it is recorded.
    merge_delay: Duration,
    /// The error every later call fails with, while set.
    failure: Option<String>,
    /// Every call, in order.
    calls: Vec<WorkspaceCall>,
}

/// The base commit the fake reports for a worktree.
pub const FAKE_BASE_SHA: &str = "0123456789abcdef0123456789abcdef01234567";

/// The target head the fake reports for a merge nobody set an answer for.
pub const FAKE_MERGED_SHA: &str = "89abcdef0123456789abcdef0123456789abcdef";

/// A merge of every branch of `req` into its target, moved to [`FAKE_MERGED_SHA`].
fn all_merged(req: &MergeRequest) -> MergedWorkspaces {
    let merged = |b: &MergeBranch| MergedWorkspace {
        sub_agent_id: b.sub_agent_id.clone(),
        outcome: MergeOutcome::Merged,
        conflict_files: Vec::new(),
        truncated: false,
    };
    MergedWorkspaces {
        target: MergeTarget::Updated,
        head_sha: FAKE_MERGED_SHA.into(),
        results: req.branches.iter().map(merged).collect(),
    }
}

/// The workspace the fake daemon makes for `req`, as the daemon names it.
fn workspace_for(req: &WorkspaceRequest) -> PreparedWorkspace {
    let path = format!("~/.sub-agents/{}", req.sub_agent_id);
    match req.repo_path {
        Some(_) => PreparedWorkspace {
            path,
            kind: "worktree".into(),
            branch: format!("sub/{}", req.sub_agent_id),
            base_sha: FAKE_BASE_SHA.into(),
        },
        None => PreparedWorkspace {
            path,
            kind: "folder".into(),
            branch: String::new(),
            base_sha: String::new(),
        },
    }
}

impl FakeWorkspaces {
    /// Records `call`, then the failure set with [`FakeDesktopDriver::fail_workspaces`], if any.
    fn record(&mut self, call: WorkspaceCall) -> Result<(), DriverError> {
        self.calls.push(call);
        self.failure
            .clone()
            .map_or(Ok(()), |e| Err(DriverError::new(e)))
    }
}

impl FakeDesktopDriver {
    /// Makes every later `finish_workspace` answer `finished`.
    pub fn set_finish_workspace(&self, finished: FinishedWorkspace) {
        self.workspaces.lock().unwrap().finish = finished;
    }

    /// Makes every later `merge_workspaces` answer `merged`, or, with `None`, merge every branch.
    pub fn set_merge_workspaces(&self, merged: Option<MergedWorkspaces>) {
        self.workspaces.lock().unwrap().merged = merged;
    }

    /// Makes every later `merge_workspaces` take `delay` before it answers (after it is recorded).
    pub fn set_merge_delay(&self, delay: Duration) {
        self.workspaces.lock().unwrap().merge_delay = delay;
    }

    /// Makes every later workspace call fail with `error` (after it is recorded), or, with
    /// `None`, answer again.
    pub fn fail_workspaces(&self, error: Option<&str>) {
        self.workspaces.lock().unwrap().failure = error.map(str::to_string);
    }

    /// Every workspace call so far, in order; these are not in [`FakeDesktopDriver::calls`].
    #[must_use]
    pub fn workspace_calls(&self) -> Vec<WorkspaceCall> {
        self.workspaces.lock().unwrap().calls.clone()
    }
}

#[async_trait]
impl WorkspaceDriver for FakeDesktopDriver {
    /// Answers `~/.sub-agents/<sub_agent_id>`: a worktree on branch `sub/<sub_agent_id>` at
    /// [`FAKE_BASE_SHA`] when a repository is named, else a folder. A repeated request id answers
    /// the workspace it made first.
    async fn prepare_workspace(
        &self,
        vm: &VmSpec,
        req: &WorkspaceRequest,
    ) -> Result<PreparedWorkspace, DriverError> {
        let mut state = self.workspaces.lock().unwrap();
        state.record(WorkspaceCall::Prepare {
            vm_id: vm.id.clone(),
            request: req.clone(),
        })?;
        let made = state.prepared.entry(req.request_id.clone());
        Ok(made.or_insert_with(|| workspace_for(req)).clone())
    }

    /// Answers what [`FakeDesktopDriver::set_finish_workspace`] set; not kept until then.
    async fn finish_workspace(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        sub_agent_id: &str,
        repo_path: Option<&str>,
        base_sha: &str,
    ) -> Result<FinishedWorkspace, DriverError> {
        let mut state = self.workspaces.lock().unwrap();
        state.record(WorkspaceCall::Finish {
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            sub_agent_id: sub_agent_id.to_string(),
            repo_path: repo_path.map(str::to_string),
            base_sha: base_sha.to_string(),
        })?;
        Ok(state.finish.clone())
    }

    /// Answers what [`FakeDesktopDriver::set_merge_workspaces`] set, else every branch merged
    /// into an updated target at [`FAKE_MERGED_SHA`], after the
    /// [`FakeDesktopDriver::set_merge_delay`].
    async fn merge_workspaces(
        &self,
        vm: &VmSpec,
        req: &MergeRequest,
    ) -> Result<MergedWorkspaces, DriverError> {
        let (recorded, delay) = {
            let mut state = self.workspaces.lock().unwrap();
            let recorded = state.record(WorkspaceCall::Merge {
                vm_id: vm.id.clone(),
                request: req.clone(),
            });
            (recorded, state.merge_delay)
        };
        tokio::time::sleep(delay).await;
        recorded?;
        let state = self.workspaces.lock().unwrap();
        Ok(state.merged.clone().unwrap_or_else(|| all_merged(req)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine::VmKind;

    fn vm() -> VmSpec {
        VmSpec {
            id: "01J9ZK3Q4R5S6T7V8W9XYZABCD".to_string(),
            user_id: "user".to_string(),
            kind: VmKind::Shared,
            agent_id: None,
            image_version: "base-1".to_string(),
            size: None,
            fresh_root: false,
        }
    }

    fn request(request_id: &str, sub_agent_id: &str, repo_path: Option<&str>) -> WorkspaceRequest {
        WorkspaceRequest {
            agent_id: "agent".into(),
            sub_agent_id: sub_agent_id.into(),
            repo_path: repo_path.map(str::to_string),
            base_ref: "main".into(),
            request_id: request_id.into(),
        }
    }

    #[tokio::test]
    async fn a_repository_makes_a_worktree_and_none_a_folder_once_per_request_id() {
        let fake = FakeDesktopDriver::new();
        let first = request("r1", "s1", Some("~/repo"));
        let made = fake.prepare_workspace(&vm(), &first).await.unwrap();
        let again = request("r1", "s2", None);
        let repeated = fake.prepare_workspace(&vm(), &again).await.unwrap();
        let folder = request("r2", "s3", None);
        let plain = fake.prepare_workspace(&vm(), &folder).await.unwrap();

        let worktree = PreparedWorkspace {
            path: "~/.sub-agents/s1".into(),
            kind: "worktree".into(),
            branch: "sub/s1".into(),
            base_sha: FAKE_BASE_SHA.into(),
        };
        assert_eq!((&made, &repeated), (&worktree, &worktree));
        assert_eq!(
            (plain.path.as_str(), plain.kind.as_str()),
            ("~/.sub-agents/s3", "folder")
        );
        assert_eq!(
            (plain.branch, plain.base_sha),
            (String::new(), String::new())
        );
        let vm_id = vm().id;
        let prepare = |request| WorkspaceCall::Prepare {
            vm_id: vm_id.clone(),
            request,
        };
        let calls = [prepare(first), prepare(again), prepare(folder)];
        assert_eq!(fake.workspace_calls(), calls);
    }

    #[tokio::test]
    async fn finish_answers_what_a_test_set_and_a_failure_is_recorded_then_returned() {
        let fake = FakeDesktopDriver::new();
        let none = fake.finish_workspace(&vm(), "a", "s", None, "").await;
        assert_eq!(none.unwrap(), FinishedWorkspace::default());
        let kept = FinishedWorkspace {
            kept: true,
            head_sha: "def".into(),
        };
        fake.set_finish_workspace(kept.clone());
        let got = fake
            .finish_workspace(&vm(), "a", "s", Some("~/repo"), "abc")
            .await;
        assert_eq!(got.unwrap(), kept);

        fake.fail_workspaces(Some("workspace_refused"));
        let req = request("r1", "s", None);
        let err = fake.prepare_workspace(&vm(), &req).await.unwrap_err();
        assert_eq!(err.message(), "workspace_refused");
        let calls = fake.workspace_calls();
        assert_eq!(calls.len(), 3);
        let finish = WorkspaceCall::Finish {
            vm_id: vm().id,
            agent_id: "a".into(),
            sub_agent_id: "s".into(),
            repo_path: Some("~/repo".into()),
            base_sha: "abc".into(),
        };
        assert_eq!(calls[1], finish);
        fake.fail_workspaces(None);
        assert!(fake.prepare_workspace(&vm(), &req).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn merge_merges_every_branch_until_set_waits_its_delay_and_fails_with_the_rest() {
        let fake = FakeDesktopDriver::new();
        let branch = |id: &str| MergeBranch {
            sub_agent_id: id.into(),
            head_sha: String::new(),
        };
        let req = MergeRequest {
            agent_id: "a".into(),
            repo_path: "~/repo".into(),
            target_branch: "main".into(),
            branches: vec![branch("s1"), branch("s2")],
            request_id: "r1".into(),
        };
        let all = fake.merge_workspaces(&vm(), &req).await.unwrap();
        let outcome = |r: &MergedWorkspace| (r.sub_agent_id.clone(), r.outcome);
        let outcomes: Vec<_> = all.results.iter().map(outcome).collect();
        assert_eq!(
            outcomes,
            [
                ("s1".to_string(), MergeOutcome::Merged),
                ("s2".to_string(), MergeOutcome::Merged)
            ]
        );
        assert_eq!(
            (all.target, &*all.head_sha),
            (MergeTarget::Updated, FAKE_MERGED_SHA)
        );

        let busy = MergedWorkspaces {
            target: MergeTarget::Busy,
            head_sha: "abc".into(),
            results: Vec::new(),
        };
        fake.set_merge_workspaces(Some(busy.clone()));
        fake.set_merge_delay(Duration::from_secs(30));
        let begun = tokio::time::Instant::now();
        assert_eq!(fake.merge_workspaces(&vm(), &req).await.unwrap(), busy);
        assert_eq!(begun.elapsed(), Duration::from_secs(30));

        fake.fail_workspaces(Some("workspace_refused"));
        let err = fake.merge_workspaces(&vm(), &req).await.unwrap_err();
        assert_eq!(err.message(), "workspace_refused");
        let merge = WorkspaceCall::Merge {
            vm_id: vm().id,
            request: req,
        };
        assert_eq!(fake.workspace_calls(), vec![merge; 3]);
    }
}
