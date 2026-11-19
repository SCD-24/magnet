//! One branch of a merge: whether its workspace is committed, and the merge of its commit into
//! the commit the target has reached so far. Nothing is moved or removed here: a fast-forward
//! and a merge commit are only the next commit to carry on from. The git calls of a merge are
//! here too: each one starts and runs within the bounds its phase gives it.
//!
//! The branch is read once, as a commit id through its full ref name, and that id is what is
//! merged: a tag or another ref with the short name `sub/<id>` is never taken for the branch.

use super::super::end::STATUS;
use super::super::target::{commit_of, strings};
use super::super::{DesktopManager, Said, WorkspaceError, Ws, DEVFLOW};
use super::parse::{conflict_of, tree_of, BranchOutcome, BranchResult};
use super::{Branch, Phase, Run};

/// What happened to one branch.
pub(super) struct Step {
    /// The result the call answers for it.
    pub(super) result: BranchResult,
    /// The commit the target has reached with it, when that changed.
    pub(super) cur: Option<String>,
    /// The commit of the branch when it exists and is merged: what the clean-up removes.
    pub(super) sha: Option<String>,
}

impl Step {
    /// A step of the sub-agent `id` that changes nothing, with `outcome`.
    pub(super) fn plain(id: &str, outcome: BranchOutcome) -> Self {
        let result = BranchResult {
            sub_agent_id: id.to_string(),
            outcome,
            conflict_files: Vec::new(),
            conflict_files_truncated: false,
        };
        let (cur, sha) = (None, None);
        Self { result, cur, sha }
    }

    /// The step of a merged branch that was at `sha`; `cur` is the commit to carry on from when
    /// the merge made or reached a new one.
    fn merged(b: &Branch, cur: Option<String>, sha: &str) -> Self {
        let sha = Some(sha.to_string());
        let plain = Self::plain(&b.id, BranchOutcome::Merged);
        Self { cur, sha, ..plain }
    }

    /// The step of a branch that conflicts in `files`.
    fn conflict(b: &Branch, files: Vec<String>, truncated: bool) -> Self {
        let mut step = Self::plain(&b.id, BranchOutcome::Conflict);
        step.result.conflict_files = files;
        step.result.conflict_files_truncated = truncated;
        step
    }
}

/// What a git command printed, or `None` when git ran and failed: the fact asked about does not
/// hold. Every other failure, a timeout among them, stays a failure.
pub(super) fn holds<T>(said: Ws<T>) -> Ws<Option<T>> {
    match said {
        Ok(said) => Ok(Some(said)),
        Err(WorkspaceError::GitFailed) => Ok(None),
        Err(other) => Err(other),
    }
}

impl DesktopManager {
    /// Merges the branch of `b` into `cur`, the commit the target has reached so far. A branch
    /// that is gone is merged when the commit stored for it is in `cur`, else missing. A branch
    /// whose folder is not committed is left alone. A branch already in `cur` is merged, one
    /// ahead of `cur` is a fast-forward, any other goes through a merge without a working tree.
    pub(super) async fn merge_branch(&self, run: &Run, b: &Branch, cur: &str) -> Ws<Step> {
        let branch = b.t.branch_ref();
        let spec = format!("{branch}^{{commit}}");
        let Some(sha) = self.commit_at(run, &spec).await? else {
            // An earlier call merged it and removed it.
            let known = !b.head_sha.is_empty();
            let merged = known && self.contains(run, &b.head_sha, cur).await?;
            let outcome = [BranchOutcome::Missing, BranchOutcome::Merged][usize::from(merged)];
            return Ok(Step::plain(&b.id, outcome));
        };
        if b.t.exists()? && !self.committed(run, b, &branch).await? {
            return Ok(Step::plain(&b.id, BranchOutcome::Uncommitted));
        }
        if self.contains(run, &sha, cur).await? {
            return Ok(Step::merged(b, None, &sha));
        }
        if self.contains(run, cur, &sha).await? {
            return Ok(Step::merged(b, Some(sha.clone()), &sha));
        }
        self.three_way(run, b, cur, &sha).await
    }

    /// Whether the folder of `b` holds nothing that its branch `branch` does not: its HEAD is on
    /// that branch (a detached HEAD or another branch could hold commits the branch lacks) and
    /// its status prints nothing. A git that fails on either says no.
    async fn committed(&self, run: &Run, b: &Branch, branch: &str) -> Ws<bool> {
        let (dir, start) = (b.t.dir(), Phase::Start);
        let head = self.git_in(run, start, &dir, &["symbolic-ref", "HEAD"]);
        let on_branch = |said: (Vec<u8>, bool)| said.0 == format!("{branch}\n").as_bytes();
        if !holds(head.await)?.is_some_and(on_branch) {
            return Ok(false);
        }
        let status = self.guarded(run, start, &dir, &dir, &STATUS).await;
        Ok(holds(status)?.is_some_and(|said| said.is_empty()))
    }

    /// The merge of the commit `sha` into `cur` without a working tree: a clean one becomes a
    /// merge commit, one with conflicts names its paths, anything else failed.
    async fn three_way(&self, run: &Run, b: &Branch, cur: &str, sha: &str) -> Ws<Step> {
        let merge = ["merge-tree", "--write-tree", "--name-only", "--no-messages"];
        let merge: Vec<&str> = merge.into_iter().chain([cur, sha]).collect();
        let failed = || Step::plain(&b.id, BranchOutcome::Failed);
        let (tree, conflict) = match self.git_raw(run, true, &merge).await? {
            (0, said, cut) => (tree_of(&said, cut), None),
            (1, said, cut) => (None, conflict_of(&said, cut)),
            _ => (None, None),
        };
        if let Some((files, truncated)) = conflict {
            return Ok(Step::conflict(b, files, truncated));
        }
        let Some(tree) = tree else {
            return Ok(failed());
        };
        let message = format!("Merge branch '{}' into {}", b.t.branch, run.target);
        let commit = ["commit-tree", &tree, "-p", cur, "-p", sha, "-m", &message];
        let (status, said, cut) = self.git_raw(run, false, &commit).await?;
        // Without a committer identity, for one, git makes no commit.
        let made = commit_of(&said).ok().filter(|_| status == 0 && !cut);
        Ok(made.map_or_else(failed, |made| Step::merged(b, Some(made), sha)))
    }

    /// The commit the revision `spec` of the repository names; `None` when git finds none.
    pub(super) async fn commit_at(&self, run: &Run, spec: &str) -> Ws<Option<String>> {
        let verify = ["rev-parse", "--verify", spec];
        let said = holds(self.git_in(run, Phase::Start, &run.repo, &verify).await)?;
        said.map(|(said, _)| commit_of(&said)).transpose()
    }

    /// Whether the commit `old` is an ancestor of the commit `new`, or the same.
    pub(super) async fn contains(&self, run: &Run, old: &str, new: &str) -> Ws<bool> {
        let ask = ["merge-base", "--is-ancestor", old, new];
        let said = self.git_in(run, Phase::Start, &run.repo, &ask).await;
        Ok(holds(said)?.is_some())
    }

    /// Runs `git <args>` in the folder `dir` within the bounds of `phase`; what it printed.
    pub(super) async fn git_in(
        &self,
        run: &Run,
        phase: Phase,
        dir: &str,
        args: &[&str],
    ) -> Ws<Said> {
        let limits = run.clock.limits(phase)?;
        self.git_out(run.t(), dir, args, limits).await
    }

    /// The git arguments `args` behind the overrides the config of the folder `config_of`
    /// asks for: the probe runs there now, never cached. The probe of a move runs like any
    /// command before it, so the move itself still starts before the deadline.
    async fn guarded_line(
        &self,
        run: &Run,
        phase: Phase,
        config_of: &str,
        args: &[&str],
    ) -> Ws<Vec<String>> {
        let probe = [phase, Phase::Start][usize::from(phase == Phase::Move)];
        let limits = run.clock.limits(probe)?;
        let mut line = self.guard(run.t(), config_of, limits).await?;
        line.extend(strings(args));
        Ok(line)
    }

    /// Runs `git <args>` in `run_in` with the filters overridden that the config of `config_of`
    /// names, within the bounds of `phase`; what it printed.
    pub(super) async fn guarded(
        &self,
        run: &Run,
        phase: Phase,
        config_of: &str,
        run_in: &str,
        args: &[&str],
    ) -> Ws<Vec<u8>> {
        let line = self.guarded_line(run, phase, config_of, args).await?;
        let line: Vec<&str> = line.iter().map(String::as_str).collect();
        Ok(self.git_in(run, phase, run_in, &line).await?.0)
    }

    /// Runs `git <args>` in the repository before the move and returns the unit's own exit
    /// status and output, with the filters overridden when `guard` is set. For the steps whose
    /// failure is an answer to read, not an error.
    pub(super) async fn git_raw(
        &self,
        run: &Run,
        guard: bool,
        args: &[&str],
    ) -> Ws<(i32, Vec<u8>, bool)> {
        let mut command = strings(&[DEVFLOW, "--repo", &run.repo, "git", "--"]);
        if guard {
            let line = self.guarded_line(run, Phase::Start, &run.repo, args);
            command.extend(line.await?);
        } else {
            command.extend(strings(args));
        }
        let limits = run.clock.limits(Phase::Start)?;
        self.run_unit(run.t(), &command, limits).await
    }
}
