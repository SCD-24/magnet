//! Proofs on the built image of the sub-agent workspace RPCs (`PrepareWorkspace`,
//! `FinishWorkspace`, `MergeWorkspaces`) against real git: each case starts its own agent with a
//! fresh repository `~/repo` of one commit on `main` and a committer identity in its own config.
//! The helpers here are shared with `workspaces_safety.rs`.

use guard_proto::vmdaemon::v1::MergeOutcome::{Conflict, Merged, Skipped, Uncommitted};
use guard_proto::vmdaemon::v1::{
    FinishWorkspaceResponse, MergeBranch, MergeOutcome, MergeResult, MergeTarget,
    MergeWorkspacesRequest, MergeWorkspacesResponse, PrepareWorkspaceResponse,
};

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use tonic::transport::Channel;
use tonic::Response;

use super::exec_options::home_of;
use super::workspaces_safety::{finish_req, prepare_req};
use super::*;

/// The repository every case makes, as the RPCs name it.
pub(super) const REPO: &str = "~/repo";
/// What the test's own git commands carry: the filter `mark` the safety cases plant copies, and
/// no hook or signing runs. The daemon's commands never get these from the test.
const SETUP_GIT: &str = "-c filter.mark.clean=cat -c filter.mark.smudge=cat \
    -c filter.mark.process= -c filter.mark.required=false -c commit.gpgSign=false \
    -c core.hooksPath=/dev/null";

/// An agent with a running desktop and the repository `~/repo` at `base`.
pub(super) struct Agent {
    /// The VM the agent lives in.
    pub(super) vm: Vm,
    /// The agent's id.
    pub(super) id: String,
    /// The agent's home in the VM.
    pub(super) home: String,
    /// The one commit of `main` the repository was made with.
    pub(super) base: String,
}

/// The test's own git in the folder `~/<dir>`, as a shell command prefix.
pub(super) fn git_at(dir: &str) -> String {
    format!("/usr/bin/git -C {dir} {SETUP_GIT}")
}

/// The workspace folder of the sub-agent `sub`, relative to the home.
pub(super) fn ws(sub: &str) -> String {
    format!(".sub-agents/{}", sub.to_ascii_lowercase())
}

/// A fresh idempotency key.
pub(super) fn request() -> String {
    format!("req-{}", new_agent())
}

/// The outcome of each branch of a merge, in request order.
pub(super) fn outcomes(merged: &MergeWorkspacesResponse) -> Vec<MergeOutcome> {
    merged.results.iter().map(MergeResult::outcome).collect()
}

/// [`Agent::start`] with a repository of the one file `a.txt`.
pub(super) async fn plain() -> Option<Agent> {
    Agent::start(&[("a.txt", "base")]).await
}

impl Agent {
    /// A new agent with its desktop and `~/repo` holding `files` (path, content) in one commit;
    /// `None` when the suite is not enabled.
    pub(super) async fn start(files: &[(&str, &str)]) -> Option<Self> {
        let vm = vm(Role::Isolated)?;
        let id = new_agent();
        ensure(&vm, &id, false).await;
        let (home, base) = (home_of(&id), String::new());
        let mut a = Self { vm, id, home, base };
        let config = format!(
            "/usr/local/bin/devflow --repo {}/repo git -- config",
            a.home
        );
        let init = format!(
            "mkdir repo && /usr/bin/git -C repo init -q -b main && \
             {config} user.name Tester && {config} user.email tester@example.invalid"
        );
        a.sh(&init).must("make the repository");
        for (file, content) in files {
            a.write(&format!("repo/{file}"), content);
        }
        let g = git_at("repo");
        let commit = format!("{g} add -A && {g} commit -q -m base && {g} rev-parse HEAD");
        a.base = a.sh(&commit).must("commit the base");
        Some(a)
    }

    /// `sh -c script` as the agent in its home, with `HOME` set to it.
    pub(super) fn sh(&self, script: &str) -> Out {
        let script = format!("export HOME={0}; cd {0} && {script}", self.home);
        as_agent(&self.vm, &self.id, &script)
    }

    /// The test's own `git <args>` in `~/<dir>`; its trimmed output.
    pub(super) fn git(&self, dir: &str, args: &str) -> String {
        self.sh(&format!("{} {args}", git_at(dir))).must(args)
    }

    /// Writes `content` to `~/<rel>`.
    pub(super) fn write(&self, rel: &str, content: &str) {
        let write = format!("printf %s '{content}' > {rel}");
        self.sh(&write).must("write a file");
    }

    /// What `~/<rel>` holds.
    pub(super) fn read(&self, rel: &str) -> String {
        self.sh(&format!("cat {rel}")).must("read a file")
    }

    /// Whether `~/<rel>` exists.
    pub(super) fn exists(&self, rel: &str) -> bool {
        exec(&self.vm, &["test", "-e", &format!("{}/{rel}", self.home)]).ok()
    }

    /// Writes `file` in `~/<dir>` and commits everything there; the new commit.
    pub(super) fn commit(&self, dir: &str, file: &str, content: &str) -> String {
        self.write(&format!("{dir}/{file}"), content);
        let g = git_at(dir);
        let commit = format!("{g} add -A && {g} commit -q -m {file} && {g} rev-parse HEAD");
        self.sh(&commit).must("commit")
    }

    /// The commit of the branch `sub/<sub>` of the repository, or `None`.
    pub(super) fn branch(&self, sub: &str) -> Option<String> {
        let name = format!("refs/heads/sub/{}", sub.to_ascii_lowercase());
        let out = self.sh(&format!("{} rev-parse --verify -q {name}", git_at("repo")));
        out.ok().then(|| out.stdout.trim().to_string())
    }

    /// The commit `main` is at.
    pub(super) fn main(&self) -> String {
        self.git("repo", "rev-parse refs/heads/main")
    }

    /// The commit `sha` followed by its parents.
    pub(super) fn parents(&self, sha: &str) -> String {
        self.git("repo", &format!("rev-list --parents -n1 {sha}"))
    }

    /// Asserts that a merge answered `want` as the target's commit and left `main` there.
    pub(super) fn assert_main(&self, merged: &MergeWorkspacesResponse, want: &str) {
        assert_eq!(merged.head_sha, want, "the answered target commit");
        assert_eq!(self.main(), want, "the commit main is at");
    }

    /// The daemon's client as the Computer Runtime.
    pub(super) async fn rt(&self) -> DesktopClient<Channel> {
        client(&self.vm, Who::Runtime).await.unwrap()
    }

    /// `PrepareWorkspace` of `sub` on `~/repo` from `HEAD` with `request_id`.
    pub(super) async fn try_prepare(
        &self,
        sub: &str,
        id: &str,
    ) -> Result<PrepareWorkspaceResponse, Status> {
        let req = prepare_req(&self.id, sub, REPO, id);
        let mut c = self.rt().await;
        c.prepare_workspace(req).await.map(Response::into_inner)
    }

    /// [`Self::try_prepare`] with a fresh request, which must succeed.
    pub(super) async fn prepare(&self, sub: &str) -> PrepareWorkspaceResponse {
        let made = self.try_prepare(sub, &request()).await;
        made.unwrap_or_else(|e| panic!("PrepareWorkspace failed: {e}"))
    }

    /// `FinishWorkspace` of `sub` on `~/repo` from `base_sha`, which must succeed.
    pub(super) async fn finish(&self, sub: &str, base_sha: &str) -> FinishWorkspaceResponse {
        let req = finish_req(&self.id, sub, base_sha, REPO);
        let ended = self.rt().await.finish_workspace(req).await;
        let ended = ended.unwrap_or_else(|e| panic!("FinishWorkspace failed: {e}"));
        ended.into_inner()
    }

    /// `MergeWorkspaces` of `branches` (sub-agent, head) into `target` with `request_id`.
    pub(super) async fn try_merge(
        &self,
        target: &str,
        branches: &[(&str, &str)],
        request_id: &str,
    ) -> Result<MergeWorkspacesResponse, Status> {
        let req = merge_req(&self.id, REPO, target, branches, request_id);
        let mut c = self.rt().await;
        c.merge_workspaces(req).await.map(Response::into_inner)
    }

    /// [`Self::try_merge`] into `main` with a fresh request, which must succeed.
    pub(super) async fn merge(&self, branches: &[(&str, &str)]) -> MergeWorkspacesResponse {
        let merged = self.try_merge("main", branches, &request()).await;
        merged.unwrap_or_else(|e| panic!("MergeWorkspaces failed: {e}"))
    }

    /// Prepares the workspace of `sub`, commits `file` there and finishes it, which keeps it at
    /// that commit; the commit.
    pub(super) async fn committed(&self, sub: &str, file: &str, content: &str) -> String {
        self.prepare(sub).await;
        let head = self.commit(&ws(sub), file, content);
        let ended = self.finish(sub, &self.base).await;
        assert!(ended.kept, "a workspace with a commit was not kept");
        assert_eq!(ended.head_sha, head);
        head
    }

    /// Stops the agent's desktop.
    pub(super) async fn end(self) {
        stop(&self.vm, &self.id).await;
    }
}

/// A `MergeWorkspaces` request of `branches` (sub-agent, head).
pub(super) fn merge_req(
    id: &str,
    repo: &str,
    target: &str,
    branches: &[(&str, &str)],
    req: &str,
) -> MergeWorkspacesRequest {
    let branches = branches.iter().map(|(sub, head)| MergeBranch {
        sub_agent_id: (*sub).into(),
        head_sha: (*head).into(),
    });
    MergeWorkspacesRequest {
        agent_id: id.into(),
        repo_path: repo.into(),
        target_branch: target.into(),
        branches: branches.collect(),
        request_id: req.into(),
    }
}

/// Prepare makes a worktree on `sub/<id>` at the repository's `HEAD`; the same request answers
/// the same and adds no second worktree.
#[tokio::test]
async fn prepare_makes_a_worktree_on_its_branch_and_a_repeated_request_adds_nothing() {
    let Some(a) = plain().await else { return };
    let (sub, req) = (new_agent(), request());
    let made = a.try_prepare(&sub, &req).await.unwrap();
    let lower = sub.to_ascii_lowercase();
    assert_eq!(made.path, format!("~/.sub-agents/{lower}"));
    assert_eq!(
        (made.kind.as_str(), made.base_sha.as_str()),
        ("worktree", &*a.base)
    );
    assert_eq!(made.branch, format!("sub/{lower}"));
    let dir = ws(&sub);
    let head = a.git(&dir, "symbolic-ref HEAD");
    assert_eq!(head, format!("refs/heads/sub/{lower}"));
    assert_eq!(a.git(&dir, "rev-parse HEAD"), a.base);

    let again = a.try_prepare(&sub, &req).await.unwrap();
    assert_eq!(again, made);
    let list = a.git("repo", "worktree list --porcelain");
    let worktrees = list.lines().filter(|l| l.starts_with("worktree ")).count();
    assert_eq!(worktrees, 2, "{list}");
    a.end().await;
}

/// Finish removes an unchanged workspace with its branch and keeps one that holds a commit.
#[tokio::test]
async fn finish_removes_an_unchanged_workspace_and_keeps_one_with_a_commit() {
    let Some(a) = plain().await else { return };
    let unchanged = new_agent();
    a.prepare(&unchanged).await;
    let ended = a.finish(&unchanged, &a.base).await;
    assert!(!ended.kept && ended.head_sha.is_empty(), "{ended:?}");
    assert!(!a.exists(&ws(&unchanged)), "the unchanged folder stayed");
    assert_eq!(a.branch(&unchanged), None, "the unchanged branch stayed");

    let worked = new_agent();
    let head = a.committed(&worked, "one.txt", "one").await;
    assert!(a.exists(&ws(&worked)), "the folder with a commit went");
    assert_eq!(a.branch(&worked), Some(head));
    a.end().await;
}

/// Two branches with different files merge into the checked-out `main`: the first by a
/// fast-forward, the second by a merge commit, and both workspaces are removed.
#[tokio::test]
async fn merge_takes_two_branches_into_the_checked_out_target_and_removes_them() {
    let Some(a) = plain().await else { return };
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "one.txt", "one").await;
    let h2 = a.committed(&two, "two.txt", "two").await;
    let merged = a.merge(&[(&one, &h1), (&two, &h2)]).await;
    assert_eq!(merged.target(), MergeTarget::Updated);
    assert_eq!(outcomes(&merged), [Merged, Merged]);
    a.assert_main(&merged, &merged.head_sha);
    let files = (a.read("repo/one.txt"), a.read("repo/two.txt"));
    assert_eq!(files, ("one".into(), "two".into()));
    for sub in [&one, &two] {
        assert!(!a.exists(&ws(sub)), "a merged folder stayed");
        assert_eq!(a.branch(sub), None, "a merged branch stayed");
    }
    let head = &merged.head_sha;
    assert_eq!(a.parents(head), format!("{head} {h1} {h2}"));
    assert_eq!(a.sh("ls -A .sub-agents").must("list"), ".requests");
    a.end().await;
}

/// Two branches that change the same line: the first merges, the second conflicts on that path
/// and keeps its folder and branch, and the repository's working tree stays clean.
#[tokio::test]
async fn merge_reports_a_conflict_and_keeps_the_conflicting_workspace() {
    let Some(a) = plain().await else { return };
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "a.txt", "one").await;
    let h2 = a.committed(&two, "a.txt", "two").await;
    let merged = a.merge(&[(&one, &h1), (&two, &h2)]).await;
    assert_eq!(outcomes(&merged), [Merged, Conflict]);
    assert_eq!(merged.results[1].conflict_files, ["a.txt"]);
    a.assert_main(&merged, &h1);
    assert!(a.exists(&ws(&two)), "the conflicting folder went");
    assert_eq!(a.branch(&two), Some(h2));
    assert_eq!(a.git("repo", "status --porcelain"), "");
    a.end().await;
}

/// An uncommitted change to a tracked file of the checked-out target makes it busy: nothing is
/// merged and both workspaces stay.
#[tokio::test]
async fn merge_into_a_target_with_a_tracked_change_is_busy_and_merges_nothing() {
    let Some(a) = plain().await else { return };
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "one.txt", "one").await;
    let h2 = a.committed(&two, "two.txt", "two").await;
    a.write("repo/a.txt", "dirty");
    let merged = a.merge(&[(&one, &h1), (&two, &h2)]).await;
    assert_eq!(merged.target(), MergeTarget::Busy);
    assert_eq!(outcomes(&merged), [Skipped, Skipped]);
    a.assert_main(&merged, &a.base);
    assert!(a.exists(&ws(&one)) && a.exists(&ws(&two)), "a folder went");
    a.end().await;
}

/// A workspace with a file it did not commit is uncommitted and kept.
#[tokio::test]
async fn merge_of_a_workspace_with_an_uncommitted_file_keeps_it() {
    let Some(a) = plain().await else { return };
    let sub = new_agent();
    let head = a.committed(&sub, "one.txt", "one").await;
    a.write(&format!("{}/stray.txt", ws(&sub)), "stray");
    let merged = a.merge(&[(&sub, &head)]).await;
    assert_eq!(outcomes(&merged), [Uncommitted]);
    assert_eq!(merged.target(), MergeTarget::Unchanged);
    assert!(a.exists(&ws(&sub)), "the uncommitted folder went");
    assert_eq!(a.branch(&sub), Some(head));
    a.end().await;
}

/// `~/.sub-agents` replaced by a symlink: Prepare is refused and makes nothing through the link.
#[tokio::test]
async fn prepare_through_a_symlinked_workspace_folder_is_refused() {
    let Some(a) = plain().await else { return };
    let link = "mkdir elsewhere && ln -s elsewhere .sub-agents";
    a.sh(link).must("plant the link");
    let sub = new_agent();
    let refused = a.try_prepare(&sub, &request()).await.unwrap_err();
    assert_eq!(refused.code(), Code::FailedPrecondition, "{refused}");
    assert_eq!(refused.message(), "workspace_refused");
    let made = a.sh("ls -A elsewhere").must("list");
    assert_eq!(made, "", "made through the link");
    assert_eq!(a.branch(&sub), None, "a branch was made");
    a.end().await;
}

/// Another workload than the Computer Runtime is denied each of the three RPCs.
#[tokio::test]
async fn another_workload_is_denied_every_workspace_rpc() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let (id, sub) = (new_agent(), new_agent());
    let mut c = client(&vm, Who::OtherWorkload).await.unwrap();
    let merge = merge_req(&id, REPO, "main", &[(&sub, "")], &request());
    let denied = [
        c.prepare_workspace(prepare_req(&id, &sub, REPO, &request()))
            .await
            .map(drop),
        c.finish_workspace(finish_req(&id, &sub, "", REPO))
            .await
            .map(drop),
        c.merge_workspaces(merge).await.map(drop),
    ];
    for denied in denied {
        let denied = denied.expect_err("another workload was let through");
        assert_eq!(denied.code(), Code::PermissionDenied, "{denied}");
        assert_eq!(denied.message(), "caller_not_allowed");
    }
}
