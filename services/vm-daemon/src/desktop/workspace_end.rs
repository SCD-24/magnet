//! How a worktree workspace ends. Nothing unmerged is ever deleted: the folder is removed only
//! when its HEAD is on its own branch, that branch is still at the base and the folder is clean;
//! the branch is deleted only by a compare-and-swap against the base, never by `git branch`.
//! The branch is always named in full (`refs/heads/sub/<id>`), never by its short name.

use super::target::{commit_of, Target};
use super::{DesktopManager, FinishedWorkspace, WorkspaceError, Ws};

/// The status that says whether a folder holds a change. Submodules are not entered: git drops
/// the `-c` settings for the commands it runs inside one, whose own config could name a program.
pub(super) const STATUS: [&str; 3] = ["status", "--porcelain", "--ignore-submodules=all"];

/// The answer for a workspace that was kept, with the commit a merge will take.
fn kept(head_sha: String) -> FinishedWorkspace {
    let kept = true;
    FinishedWorkspace { kept, head_sha }
}

/// What a git command printed, or `None` when git ran and failed: the fact asked about does not
/// hold. Every other failure, a timeout among them, stays a failure.
fn holds(said: Ws<Vec<u8>>) -> Ws<Option<Vec<u8>>> {
    match said {
        Ok(said) => Ok(Some(said)),
        Err(WorkspaceError::GitFailed) => Ok(None),
        Err(other) => Err(other),
    }
}

impl DesktopManager {
    /// Ends the worktree workspace of `t`, of the repository at the absolute path `repo`, under
    /// its lock. An existing folder is removed, with its branch, only when its HEAD is on that
    /// branch, the branch is at `base_sha` and the folder is clean; anything else is kept, with
    /// the branch's commit (the folder's HEAD when the branch is gone). A missing folder is ended
    /// when its branch is gone or still at `base_sha`, and kept when the branch holds commits.
    pub(super) async fn end_worktree(
        &self,
        t: &Target,
        repo: &str,
        base_sha: &str,
    ) -> Ws<FinishedWorkspace> {
        let branch = t.branch_ref();
        if !t.exists()? {
            return match self.branch_commit(t, repo, &branch).await? {
                Some(at) if at == base_sha => self.drop_branch(t, repo, &branch, base_sha).await,
                Some(at) => Ok(kept(at)),
                None => Ok(FinishedWorkspace::default()),
            };
        }
        let dir = t.dir();
        let head = holds(self.git(t, &dir, &["symbolic-ref", "HEAD"]).await)?;
        let on_branch = head.is_some_and(|said| said == format!("{branch}\n").as_bytes());
        let Some(at) = self.branch_commit(t, repo, &branch).await? else {
            let head = self.git(t, &dir, &["rev-parse", "HEAD"]).await?;
            return Ok(kept(commit_of(&head)?));
        };
        if !(on_branch && at == base_sha && self.is_clean(t, &dir).await?) {
            return Ok(kept(at));
        }
        // Git checks that the workspace is clean with a status inside it, under the workspace's
        // own config: that is the config the probe reads.
        let remove = ["worktree", "remove", &dir];
        self.guarded_git(t, &dir, repo, &remove).await?;
        self.drop_branch(t, repo, &branch, base_sha).await
    }

    /// The commit the branch `branch` (a full ref name) of the repository `repo` is at; `None`
    /// when git finds no such commit.
    async fn branch_commit(&self, t: &Target, repo: &str, branch: &str) -> Ws<Option<String>> {
        let spec = format!("{branch}^{{commit}}");
        let said = holds(self.git(t, repo, &["rev-parse", "--verify", &spec]).await)?;
        said.map(|said| commit_of(&said)).transpose()
    }

    /// Whether the folder `dir` holds no change: its guarded status prints nothing.
    async fn is_clean(&self, t: &Target, dir: &str) -> Ws<bool> {
        let said = holds(self.guarded_git(t, dir, dir, &STATUS).await)?;
        Ok(said.is_some_and(|said| said.is_empty()))
    }

    /// Deletes the branch `branch` while it is still at `base_sha`: a compare-and-swap, so a
    /// commit that arrived meanwhile keeps the branch, and its commit is then the answer. The
    /// ref itself is deleted, never one it points to.
    async fn drop_branch(
        &self,
        t: &Target,
        repo: &str,
        branch: &str,
        base_sha: &str,
    ) -> Ws<FinishedWorkspace> {
        let delete = ["update-ref", "--no-deref", "-d", branch, base_sha];
        if holds(self.git(t, repo, &delete).await)?.is_some() {
            return Ok(FinishedWorkspace::default());
        }
        let at = self.branch_commit(t, repo, branch).await?;
        Ok(at.map_or_default(kept))
    }
}
