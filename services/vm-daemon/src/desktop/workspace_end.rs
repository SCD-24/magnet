use super::target::{commit_of, Target};
use super::{DesktopManager, FinishedWorkspace, WorkspaceError, Ws};

pub(super) const STATUS: [&str; 3] = ["status", "--porcelain", "--ignore-submodules=all"];

fn kept(head_sha: String) -> FinishedWorkspace {
    let kept = true;
    FinishedWorkspace { kept, head_sha }
}

fn holds(said: Ws<Vec<u8>>) -> Ws<Option<Vec<u8>>> {
    match said {
        Ok(said) => Ok(Some(said)),
        Err(WorkspaceError::GitFailed) => Ok(None),
        Err(other) => Err(other),
    }
}

impl DesktopManager {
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
        let remove = ["worktree", "remove", &dir];
        self.guarded_git(t, &dir, repo, &remove).await?;
        self.drop_branch(t, repo, &branch, base_sha).await
    }

    async fn branch_commit(&self, t: &Target, repo: &str, branch: &str) -> Ws<Option<String>> {
        let spec = format!("{branch}^{{commit}}");
        let said = holds(self.git(t, repo, &["rev-parse", "--verify", &spec]).await)?;
        said.map(|said| commit_of(&said)).transpose()
    }

    async fn is_clean(&self, t: &Target, dir: &str) -> Ws<bool> {
        let said = holds(self.guarded_git(t, dir, dir, &STATUS).await)?;
        Ok(said.is_some_and(|said| said.is_empty()))
    }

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
