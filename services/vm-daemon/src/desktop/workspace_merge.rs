//! Merging sub-agent branches into a target branch of the agent's repository, in order, without
//! a working tree: `merge-tree --write-tree` computes each merged tree, `commit-tree` makes the
//! merge commit, and one fast-forward or one compare-and-swap moves the target at the end. No
//! checkout runs for the merges, so no file is written and no scratch folder is needed; the
//! conflicts are read from the command's own answer.
//!
//! Nothing unmerged is ever deleted: a folder and its branch are removed only after the target
//! holds the branch's commit, the folder by `worktree remove` without `--force` and the branch by
//! a compare-and-swap on the commit that was merged. A branch is always named in full or by its
//! commit id, never by its short name.
//!
//! No agent-controlled code runs in the units of a merge. Their `PATH` is fixed, so no program
//! of the agent is found; devflow switches off hooks and commit signing; every `status`,
//! `merge-tree`, `merge --ff-only` and `worktree remove` runs with the filters of the config
//! overridden, and a repository whose config names a merge driver is refused. Stated limit: the
//! probe and the command are two commands, so a config written between them is not seen.
//!
//! What the units print is the agent's text: it is parsed strictly and never logged.

use std::path::PathBuf;
use std::time::Duration;

use tokio::time::Instant;

use super::target::{invalid, is_commit_id, repo_rel, request_id_ok, Target};
use super::{locked, DesktopManager, WorkspaceError, Ws, UNIT_LIMITS};
use crate::desktop::input::user_name;
use crate::host::Limits;

#[path = "workspace_merge_branch.rs"]
mod branch;
#[path = "workspace_merge_parse.rs"]
mod parse;
#[path = "workspace_merge_store.rs"]
mod store;

use branch::{holds, Step};
pub use parse::{BranchOutcome, BranchResult, MergedWorkspaces, TargetOutcome};

/// After this long since the call began no command of a merge starts and the target is not
/// moved any more.
const START_DEADLINE: Duration = Duration::from_secs(300);
/// After this long since the call began nothing is cleaned up or stored any more. It stays
/// below the caller's own deadline for the call.
const HARD_LIMIT: Duration = Duration::from_secs(480);
/// The longest one command of a merge may run.
const COMMAND_LIMIT: Duration = UNIT_LIMITS.timeout;
/// How many branches one call merges.
const MAX_BRANCHES: usize = 16;
/// The status that says whether the folder a branch is checked out in holds a change that a
/// fast-forward could run into. Untracked files are not asked for: git itself refuses a
/// fast-forward that would overwrite one.
const TARGET_STATUS: [&str; 4] = [
    "status",
    "--porcelain",
    "--untracked-files=no",
    "--ignore-submodules=all",
];

/// When a command of a merge runs: what decides whether it may start and how long it may take.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    /// Before the target moves: until [`START_DEADLINE`], for at most the time left to it.
    Start,
    /// The move of the target: started before [`START_DEADLINE`], with the full command limit.
    Move,
    /// After the move: until [`HARD_LIMIT`], for at most the time left to it.
    Late,
}

/// The clock of one merge call, read through tokio so that tests run with paused time.
struct Clock(Instant);

impl Clock {
    /// The bounds of a command that starts now in `phase`; timed out when it may not start.
    fn limits(&self, phase: Phase) -> Ws<Limits> {
        let end = if phase == Phase::Late {
            HARD_LIMIT
        } else {
            START_DEADLINE
        };
        let left = end.saturating_sub(self.0.elapsed());
        if left.is_zero() {
            return Err(WorkspaceError::TimedOut);
        }
        let timeout = match phase {
            Phase::Move => COMMAND_LIMIT,
            Phase::Start | Phase::Late => left.min(COMMAND_LIMIT),
        };
        Ok(Limits {
            timeout,
            ..UNIT_LIMITS
        })
    }
}

/// One branch of a merge call.
pub(super) struct Branch {
    /// The sub-agent's id as the request named it.
    pub(super) id: String,
    /// The agent with this sub-agent's workspace and branch.
    pub(super) t: Target,
    /// The commit stored when the workspace ended, or empty.
    pub(super) head_sha: String,
}

/// One validated merge call.
pub(super) struct Run {
    /// The repository, as its canonical absolute path.
    pub(super) repo: String,
    /// The target branch.
    pub(super) target: String,
    /// The branches in merge order; never empty.
    pub(super) branches: Vec<Branch>,
    /// When the call began.
    clock: Clock,
}

impl Run {
    /// The agent the repository-level steps run as: the first branch's (only its home, uid and
    /// id matter there).
    pub(super) fn t(&self) -> &Target {
        &self.branches[0].t
    }

    /// The full name of the target branch.
    fn target_ref(&self) -> String {
        format!("refs/heads/{}", self.target)
    }

    /// The answer with the target at `head_sha` after `steps`; for a busy target every merged
    /// branch counts as skipped.
    fn answer(target: TargetOutcome, head_sha: &str, steps: Vec<Step>) -> MergedWorkspaces {
        let undone = target == TargetOutcome::Busy;
        let result = |step: Step| match step.result.outcome {
            BranchOutcome::Merged if undone => Step::plain(&step.result.sub_agent_id, SKIPPED),
            _ => step,
        };
        let results = steps.into_iter().map(|step| result(step).result).collect();
        let head_sha = head_sha.to_string();
        MergedWorkspaces {
            target,
            head_sha,
            results,
        }
    }

    /// The answer when the target is checked out with changes in the way: nothing was tried.
    fn busy(&self, old: &str) -> MergedWorkspaces {
        let skipped = self.branches.iter().map(|b| Step::plain(&b.id, SKIPPED));
        Self::answer(TargetOutcome::Busy, old, skipped.collect())
    }
}

/// The outcome of a branch that was not tried, or whose merge was undone.
const SKIPPED: BranchOutcome = BranchOutcome::Skipped;

/// The folder `path` git named, as the agent's own directory under its home with no link in its
/// path: the same check as a repository. Anything else is refused.
fn own_folder(t: &Target, path: &str) -> Ws<String> {
    let rel = path.strip_prefix(&format!("{}/", t.home));
    let rel = rel.ok_or(WorkspaceError::Refused)?;
    let one_spelling = repo_rel(&format!("~/{rel}")).is_ok_and(|rel| rel.is_some());
    let checked = t.repo(rel).ok().filter(|_| one_spelling);
    checked.ok_or(WorkspaceError::Refused)
}

impl DesktopManager {
    /// Merges the branches `refs/heads/sub/<sub_agent_id>` of `branches` (sub-agent id and the
    /// commit stored when its workspace ended, or empty) into `target_branch` of the repository
    /// `repo_path`, in the order given, and removes each merged workspace with its branch. The
    /// target moves once, by a fast-forward or a compare-and-swap, after every merge is computed
    /// and never after the start deadline. A `request_id` seen before answers what it answered.
    pub async fn merge_workspaces(
        &self,
        agent_id: &str,
        repo_path: &str,
        target_branch: &str,
        branches: &[(String, String)],
        request_id: &str,
    ) -> Result<MergedWorkspaces, WorkspaceError> {
        let clock = Clock(Instant::now());
        if !request_id_ok(request_id) {
            return Err(invalid("request_id is malformed"));
        }
        let run = self.merge_run(agent_id, repo_path, target_branch, branches, clock)?;
        let asked = store::Asked {
            repo: &run.repo,
            target: target_branch,
            branches,
        };
        let work = self.merge_locked(&run, &asked, request_id);
        locked(format!("merge:{}", run.repo), work).await
    }

    /// The validated call: every rule of the request, and the repository as the agent's own
    /// folder.
    fn merge_run(
        &self,
        agent_id: &str,
        repo_path: &str,
        target: &str,
        asked: &[(String, String)],
        clock: Clock,
    ) -> Ws<Run> {
        let rel = repo_rel(repo_path)?.ok_or_else(|| invalid("repo_path is empty"))?;
        if !parse::target_ok(target) {
            return Err(invalid("target_branch is malformed"));
        }
        if !(1..=MAX_BRANCHES).contains(&asked.len()) {
            return Err(invalid("branches must hold 1 to 16 entries"));
        }
        let mut branches: Vec<Branch> = Vec::new();
        for (id, head_sha) in asked {
            let t = self.workspace_target(agent_id, id)?;
            let t = t.ok_or_else(|| invalid("the agent has no home"))?;
            if !(head_sha.is_empty() || is_commit_id(head_sha)) {
                return Err(invalid("head_sha is malformed"));
            }
            if branches.iter().any(|known| known.t.rel == t.rel) {
                return Err(invalid("a sub_agent_id is repeated"));
            }
            let (id, head_sha) = (id.clone(), head_sha.clone());
            branches.push(Branch { id, t, head_sha });
        }
        Ok(Run {
            repo: branches[0].t.repo(rel)?,
            target: target.to_string(),
            branches,
            clock,
        })
    }

    /// The daemon's own folder of the stored answers of the agent `id`.
    fn merges_dir(&self, id: &str) -> PathBuf {
        [self.cfg.run_root.as_str(), "merges", id].iter().collect()
    }

    /// The merge of `run` under the repository's lock: the stored answer of `request_id`, or the
    /// steps and then their answer stored.
    async fn merge_locked(
        &self,
        run: &Run,
        asked: &store::Asked<'_>,
        request_id: &str,
    ) -> Ws<MergedWorkspaces> {
        let dir = self.merges_dir(&run.t().id);
        if let Some(known) = store::read(&dir, request_id, asked)? {
            return Ok(known);
        }
        let answer = self.merge_steps(run).await?;
        // After the hard limit nothing is stored: a repeated call is answered by its steps.
        if run.clock.limits(Phase::Late).is_ok() {
            if let Err(e) = store::write(&dir, request_id, asked, &answer) {
                let user = user_name(&run.t().id);
                tracing::warn!(%user, kind = ?e.kind(), "cannot store the merge answer");
            }
        }
        Ok(answer)
    }

    /// The steps of a merge: the probe, the target and where it is checked out, each branch in
    /// order, then the move and the clean-up.
    async fn merge_steps(&self, run: &Run) -> Ws<MergedWorkspaces> {
        let limits = run.clock.limits(Phase::Start)?;
        self.guard(run.t(), &run.repo, limits).await?;
        let target = format!("{}^{{commit}}", run.target_ref());
        let old = self.commit_at(run, &target).await?;
        let old = old.ok_or(WorkspaceError::TargetMissing)?;
        let checkout = self.target_checkout(run).await?;
        if let Some(folder) = &checkout {
            let said = self.guarded(run, Phase::Start, folder, folder, &TARGET_STATUS);
            if !said.await?.is_empty() {
                return Ok(run.busy(&old));
            }
        }
        let mut cur = old.clone();
        let mut steps = Vec::new();
        for b in &run.branches {
            let step = self.merge_branch(run, b, &cur).await?;
            if let Some(next) = &step.cur {
                cur.clone_from(next);
            }
            steps.push(step);
        }
        self.settle(run, checkout.as_deref(), &old, &cur, steps)
            .await
    }

    /// The folder where the target branch is checked out, checked to be the agent's own, or
    /// `None` when it is checked out nowhere. The folders of other branches are never looked at.
    async fn target_checkout(&self, run: &Run) -> Ws<Option<String>> {
        let list = ["worktree", "list", "--porcelain", "-z"];
        let (said, cut) = self.git_in(run, Phase::Start, &run.repo, &list).await?;
        let path = parse::checkout_of(&said, cut, &run.target_ref())?;
        path.map(|path| own_folder(run.t(), &path)).transpose()
    }

    /// Moves the target from `old` to `new` when they differ, then removes what was merged. A
    /// target that cannot be moved is busy: every merged branch counts as skipped and nothing is
    /// removed; the merge commits made stay unreferenced objects.
    async fn settle(
        &self,
        run: &Run,
        checkout: Option<&str>,
        old: &str,
        new: &str,
        steps: Vec<Step>,
    ) -> Ws<MergedWorkspaces> {
        let moved = new != old;
        if moved && !self.move_target(run, checkout, old, new).await? {
            return Ok(Run::answer(TargetOutcome::Busy, old, steps));
        }
        for (b, step) in run.branches.iter().zip(&steps) {
            let Some(sha) = step.sha.as_deref() else {
                continue;
            };
            if self.clean_up(run, b, sha, new).await.is_err() {
                // No text of the agent: the reason is not logged.
                let user = user_name(&b.t.id);
                tracing::warn!(%user, "a merged workspace or its branch was left in place");
            }
        }
        let target = [TargetOutcome::Unchanged, TargetOutcome::Updated][usize::from(moved)];
        Ok(Run::answer(target, new, steps))
    }

    /// Moves the target from `old` to `new`: a fast-forward in the folder `checkout` it is
    /// checked out in, or a compare-and-swap of the ref when it is checked out nowhere. `false`
    /// when git refuses (a file in the way, or the branch moved meanwhile). It starts only
    /// before the start deadline.
    async fn move_target(
        &self,
        run: &Run,
        checkout: Option<&str>,
        old: &str,
        new: &str,
    ) -> Ws<bool> {
        let moved = if let Some(folder) = checkout {
            let forward = ["merge", "--ff-only", new];
            let said = self.guarded(run, Phase::Move, folder, folder, &forward);
            holds(said.await)?.is_some()
        } else {
            let target = run.target_ref();
            let swap = ["update-ref", target.as_str(), new, old];
            holds(self.git_in(run, Phase::Move, &run.repo, &swap).await)?.is_some()
        };
        Ok(moved)
    }

    /// Removes the merged workspace of `b` and its branch, which was at `sha`, now that the
    /// target is at `new`: only when `sha` is in `new`, the folder without force (one that
    /// became dirty stays, and then its branch too), the branch by a compare-and-swap on `sha`
    /// (a commit added meanwhile keeps it).
    async fn clean_up(&self, run: &Run, b: &Branch, sha: &str, new: &str) -> Ws<()> {
        let (repo, late) = (run.repo.as_str(), Phase::Late);
        let proof = ["merge-base", "--is-ancestor", sha, new];
        self.git_in(run, late, repo, &proof).await?;
        if b.t.exists()? {
            let dir = b.t.dir();
            // Git checks the workspace with a status inside it: its config is the one probed.
            let remove = ["worktree", "remove", dir.as_str()];
            self.guarded(run, late, &dir, repo, &remove).await?;
        }
        let branch = b.t.branch_ref();
        let delete = ["update-ref", "--no-deref", "-d", branch.as_str(), sha];
        self.git_in(run, late, repo, &delete).await.map(drop)
    }
}

#[cfg(test)]
#[path = "workspace_merge_safety_tests.rs"]
mod safety_tests;
#[cfg(test)]
#[path = "workspace_merge_tests.rs"]
mod tests;
