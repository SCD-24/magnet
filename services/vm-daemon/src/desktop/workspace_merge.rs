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

const START_DEADLINE: Duration = Duration::from_secs(300);
const HARD_LIMIT: Duration = Duration::from_secs(480);
const COMMAND_LIMIT: Duration = UNIT_LIMITS.timeout;
const MAX_BRANCHES: usize = 16;
const TARGET_STATUS: [&str; 4] = [
    "status",
    "--porcelain",
    "--untracked-files=no",
    "--ignore-submodules=all",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Start,
    Move,
    Late,
}

struct Clock(Instant);

impl Clock {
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

pub(super) struct Branch {
    pub(super) id: String,
    pub(super) t: Target,
    pub(super) head_sha: String,
}

pub(super) struct Run {
    pub(super) repo: String,
    pub(super) target: String,
    pub(super) branches: Vec<Branch>,
    clock: Clock,
}

impl Run {
    pub(super) fn t(&self) -> &Target {
        &self.branches[0].t
    }

    fn target_ref(&self) -> String {
        format!("refs/heads/{}", self.target)
    }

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

    fn busy(&self, old: &str) -> MergedWorkspaces {
        let skipped = self.branches.iter().map(|b| Step::plain(&b.id, SKIPPED));
        Self::answer(TargetOutcome::Busy, old, skipped.collect())
    }
}

const SKIPPED: BranchOutcome = BranchOutcome::Skipped;

fn own_folder(t: &Target, path: &str) -> Ws<String> {
    let rel = path.strip_prefix(&format!("{}/", t.home));
    let rel = rel.ok_or(WorkspaceError::Refused)?;
    let one_spelling = repo_rel(&format!("~/{rel}")).is_ok_and(|rel| rel.is_some());
    let checked = t.repo(rel).ok().filter(|_| one_spelling);
    checked.ok_or(WorkspaceError::Refused)
}

impl DesktopManager {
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

    fn merges_dir(&self, id: &str) -> PathBuf {
        [self.cfg.run_root.as_str(), "merges", id].iter().collect()
    }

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
        if run.clock.limits(Phase::Late).is_ok() {
            if let Err(e) = store::write(&dir, request_id, asked, &answer) {
                let user = user_name(&run.t().id);
                tracing::warn!(%user, kind = ?e.kind(), "cannot store the merge answer");
            }
        }
        Ok(answer)
    }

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

    async fn target_checkout(&self, run: &Run) -> Ws<Option<String>> {
        let list = ["worktree", "list", "--porcelain", "-z"];
        let (said, cut) = self.git_in(run, Phase::Start, &run.repo, &list).await?;
        let path = parse::checkout_of(&said, cut, &run.target_ref())?;
        path.map(|path| own_folder(run.t(), &path)).transpose()
    }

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
                let user = user_name(&b.t.id);
                tracing::warn!(%user, "a merged workspace or its branch was left in place");
            }
        }
        let target = [TargetOutcome::Unchanged, TargetOutcome::Updated][usize::from(moved)];
        Ok(Run::answer(target, new, steps))
    }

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

    async fn clean_up(&self, run: &Run, b: &Branch, sha: &str, new: &str) -> Ws<()> {
        let (repo, late) = (run.repo.as_str(), Phase::Late);
        let proof = ["merge-base", "--is-ancestor", sha, new];
        self.git_in(run, late, repo, &proof).await?;
        if b.t.exists()? {
            let dir = b.t.dir();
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
