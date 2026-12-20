use guard_proto::vmdaemon::v1::MergeOutcome::{Merged, Uncommitted};
use guard_proto::vmdaemon::v1::{FinishWorkspaceRequest, MergeTarget, PrepareWorkspaceRequest};

use super::workspaces::{merge_req, outcomes, plain, request, ws, Agent, REPO};
use super::*;

const FILTERED: [(&str, &str); 2] = [("a.txt", "base"), (".gitattributes", "* filter=mark")];
const DRIVEN: [(&str, &str); 2] = [("a.txt", "base"), (".gitattributes", "* merge=mark")];

pub(super) fn prepare_req(id: &str, sub: &str, repo: &str, req: &str) -> PrepareWorkspaceRequest {
    PrepareWorkspaceRequest {
        agent_id: id.into(),
        sub_agent_id: sub.into(),
        repo_path: repo.into(),
        base_ref: "HEAD".into(),
        request_id: req.into(),
    }
}

pub(super) fn finish_req(id: &str, sub: &str, base: &str, repo: &str) -> FinishWorkspaceRequest {
    FinishWorkspaceRequest {
        agent_id: id.into(),
        sub_agent_id: sub.into(),
        base_sha: base.into(),
        repo_path: repo.into(),
    }
}

fn plant(a: &Agent, rel: &str, tail: &str) -> String {
    let script = |to: &str| {
        let lines = format!("'#!/bin/sh' 'touch \"$0.ran\"' '{tail}'");
        format!("printf '%s\\n' {lines} > {to} && chmod 755 {to}")
    };
    let probe = format!("./{rel}.probe");
    let run = format!("{probe} </dev/null >/dev/null 2>&1; test -e {probe}.ran");
    let proof = format!(
        "{} && {{ {run}; }} && rm -f {probe} {probe}.ran",
        script(&probe)
    );
    a.sh(&proof)
        .must("the marker script runs and leaves its marker");
    a.sh(&script(rel)).must("plant the script");
    format!("{rel}.ran")
}

fn arm(a: &Agent, dirs: &[&str], scope: &str, keys: &[&str], tail: &str) -> String {
    let marker = plant(a, "mark.sh", tail);
    for (dir, key) in dirs.iter().flat_map(|d| keys.iter().map(move |k| (d, k))) {
        a.git(dir, &format!("config {scope} {key} '{}/mark.sh'", a.home));
    }
    marker
}

fn touch_all(a: &Agent, dir: &str) {
    let touch = format!("find {dir} -name .git -prune -o -type f -exec touch -d 2001-01-01 {{}} +");
    a.sh(&touch).must("touch the files");
}

fn not_run(a: &Agent, marker: &str) {
    assert!(!a.exists(marker), "an agent-planted program ran ({marker})");
}

fn is_refused<T: std::fmt::Debug>(refused: Result<T, Status>) {
    let refused = refused.expect_err("the call was not refused");
    assert_eq!(refused.code(), Code::FailedPrecondition, "{refused}");
    assert_eq!(refused.message(), "workspace_refused");
}

#[tokio::test]
async fn a_git_in_the_agents_bin_folder_never_runs() {
    let Some(a) = plain().await else { return };
    a.sh("mkdir -p .local/bin").must("make the bin folder");
    let marker = plant(&a, ".local/bin/git", "exec /usr/bin/git \"$@\"");
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "one.txt", "one").await;
    let h2 = a.committed(&two, "two.txt", "two").await;
    let merged = a.merge(&[(&one, &h1), (&two, &h2)]).await;
    assert_eq!(outcomes(&merged), [Merged, Merged]);
    not_run(&a, &marker);
    a.end().await;
}

#[tokio::test]
async fn the_repositorys_filters_never_run() {
    let Some(a) = Agent::start(&FILTERED).await else {
        return;
    };
    let keys = [
        "filter.mark.clean",
        "filter.mark.smudge",
        "filter.mark.process",
    ];
    let marker = arm(&a, &["repo"], "", &keys, "exec cat");
    touch_all(&a, "repo");
    let (one, two) = (new_agent(), new_agent());
    let base = &a.base;
    a.prepare(&one).await;
    a.prepare(&two).await;
    assert_eq!(a.read(&format!("{}/a.txt", ws(&one))), "base");
    let h1 = a.commit(&ws(&one), "one.txt", "one");
    let h2 = a.commit(&ws(&two), "two.txt", "two");
    touch_all(&a, &ws(&one));
    touch_all(&a, &ws(&two));
    assert!(a.finish(&one, base).await.kept && a.finish(&two, base).await.kept);
    let merged = a.merge(&[(&one, &h1), (&two, &h2)]).await;
    assert_eq!(merged.target(), MergeTarget::Updated);
    assert_eq!(outcomes(&merged), [Merged, Merged]);
    assert_eq!(
        (a.read("repo/one.txt"), a.read("repo/two.txt")),
        ("one".into(), "two".into())
    );
    not_run(&a, &marker);
    a.end().await;
}

#[tokio::test]
async fn a_merge_driver_refuses_the_merge() {
    let Some(a) = Agent::start(&DRIVEN).await else {
        return;
    };
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "a.txt", "one").await;
    let h2 = a.committed(&two, "a.txt", "two").await;
    let marker = arm(&a, &["repo"], "", &["merge.mark.driver"], "exit 1");
    is_refused(
        a.try_merge("main", &[(&one, &h1), (&two, &h2)], &request())
            .await,
    );
    not_run(&a, &marker);
    assert_eq!(a.main(), a.base, "the target moved");
    assert_eq!((a.branch(&one), a.branch(&two)), (Some(h1), Some(h2)));
    assert!(
        a.exists(&ws(&one)) && a.exists(&ws(&two)),
        "a folder was removed"
    );
    a.end().await;
}

#[tokio::test]
async fn commit_signing_never_runs_the_agents_gpg_program() {
    let Some(a) = plain().await else { return };
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "one.txt", "one").await;
    let h2 = a.committed(&two, "two.txt", "two").await;
    a.git("repo", "config commit.gpgSign true");
    let marker = arm(&a, &["repo"], "", &["gpg.program"], "exit 1");
    let merged = a.merge(&[(&one, &h1), (&two, &h2)]).await;
    assert_eq!(outcomes(&merged), [Merged, Merged]);
    let parents = a.git(
        "repo",
        &format!("rev-list --parents -n1 {}", merged.head_sha),
    );
    assert_eq!(parents.split(' ').count(), 3, "no merge commit: {parents}");
    not_run(&a, &marker);
    a.end().await;
}

#[tokio::test]
async fn a_commit_on_a_detached_head_is_never_lost() {
    let Some(a) = plain().await else { return };
    let sub = new_agent();
    a.prepare(&sub).await;
    a.git(&ws(&sub), "checkout -q --detach");
    let detached = a.commit(&ws(&sub), "one.txt", "one");
    let ended = a.finish(&sub, &a.base).await;
    assert!(ended.kept, "a detached commit was not kept");
    let merged = a.merge(&[(&sub, &ended.head_sha)]).await;
    assert_eq!(outcomes(&merged), [Uncommitted]);
    assert!(a.exists(&ws(&sub)), "the folder was removed");
    assert_eq!(a.branch(&sub), Some(a.base.clone()));
    assert_eq!(a.git(&ws(&sub), "rev-parse HEAD"), detached);
    a.end().await;
}

#[tokio::test]
async fn a_branch_commit_behind_a_detached_head_is_never_lost() {
    let Some(a) = plain().await else { return };
    let sub = new_agent();
    a.prepare(&sub).await;
    let head = a.commit(&ws(&sub), "one.txt", "one");
    a.git(&ws(&sub), &format!("checkout -q --detach {}", a.base));
    let ended = a.finish(&sub, &a.base).await;
    assert!(ended.kept && ended.head_sha == head, "{ended:?}");
    let merged = a.merge(&[(&sub, &head)]).await;
    assert_eq!(outcomes(&merged), [Uncommitted]);
    assert!(a.exists(&ws(&sub)), "the folder was removed");
    assert_eq!(a.branch(&sub), Some(head));
    a.end().await;
}

#[tokio::test]
async fn a_tag_with_the_branchs_name_is_never_taken_for_it() {
    let Some(a) = plain().await else { return };
    let unrelated = a.git("repo", "commit-tree HEAD^{tree} -m unrelated");
    let tag = |sub: &str| format!("sub/{}", sub.to_ascii_lowercase());
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "one.txt", "one").await;
    a.git("repo", &format!("tag {} {unrelated}", tag(&one)));
    let merged = a.merge(&[(&one, &h1)]).await;
    assert_eq!(outcomes(&merged), [Merged]);
    a.assert_main(&merged, &h1);
    let base = a.prepare(&two).await.base_sha;
    a.git("repo", &format!("tag {} {unrelated}", tag(&two)));
    assert!(
        !a.finish(&two, &base).await.kept,
        "the unchanged workspace was kept"
    );
    assert_eq!(a.branch(&two), None, "the unchanged branch stayed");
    for sub in [&one, &two] {
        let at = a.git("repo", &format!("rev-parse refs/tags/{}", tag(sub)));
        assert_eq!(at, unrelated, "the tag moved or went");
    }
    a.end().await;
}

#[tokio::test]
async fn a_target_checked_out_nowhere_moves_without_touching_the_checkout() {
    let Some(a) = plain().await else { return };
    let sub = new_agent();
    let head = a.committed(&sub, "one.txt", "one").await;
    a.git("repo", "checkout -q -b other");
    let merged = a.merge(&[(&sub, &head)]).await;
    assert_eq!(merged.target(), MergeTarget::Updated);
    a.assert_main(&merged, &head);
    assert_eq!(a.git("repo", "symbolic-ref HEAD"), "refs/heads/other");
    assert!(!a.exists("repo/one.txt"), "the checkout's files changed");
    assert_eq!(a.git("repo", "status --porcelain"), "");
    a.end().await;
}

#[tokio::test]
async fn a_repeated_merge_of_removed_branches_answers_merged_and_unchanged() {
    let Some(a) = plain().await else { return };
    let (one, two) = (new_agent(), new_agent());
    let h1 = a.committed(&one, "one.txt", "one").await;
    let h2 = a.committed(&two, "two.txt", "two").await;
    let branches = [(one.as_str(), h1.as_str()), (two.as_str(), h2.as_str())];
    let first = a.merge(&branches).await;
    assert_eq!(first.target(), MergeTarget::Updated);
    let again = a.merge(&branches).await;
    assert_eq!(again.target(), MergeTarget::Unchanged);
    assert_eq!(outcomes(&again), [Merged, Merged]);
    assert_eq!(again.head_sha, first.head_sha);
    a.end().await;
}

#[tokio::test]
async fn a_merge_ignores_and_never_writes_the_agents_request_folder() {
    let Some(a) = plain().await else { return };
    let sub = new_agent();
    let head = a.committed(&sub, "one.txt", "one").await;
    let req = request();
    let forged = format!(
        r#"{{"target":"unchanged","head_sha":"{}","results":[]}}"#,
        a.base
    );
    a.write(&format!(".sub-agents/.requests/{req}"), &forged);
    let listing = || a.sh("ls -A .sub-agents/.requests").must("list");
    let before = listing();
    let merged = a.try_merge("main", &[(&sub, &head)], &req).await.unwrap();
    assert_eq!(merged.target(), MergeTarget::Updated);
    a.assert_main(&merged, &head);
    assert_eq!(listing(), before, "the merge wrote under .requests");
    assert_eq!(a.read(&format!(".sub-agents/.requests/{req}")), forged);
    a.end().await;
}

#[tokio::test]
async fn every_other_spelling_of_the_repository_is_invalid() {
    let Some(a) = plain().await else { return };
    let sub = new_agent();
    let mut c = client(&a.vm, Who::Runtime).await.unwrap();
    let control = c
        .finish_workspace(finish_req(&a.id, &sub, &a.base, REPO))
        .await;
    assert!(control.is_ok(), "the one spelling was refused: {control:?}");
    for repo in ["~/repo/", "~/./repo", "~/repo//x"] {
        let merge = merge_req(&a.id, repo, "main", &[(&sub, "")], &request());
        let refused = [
            c.prepare_workspace(prepare_req(&a.id, &sub, repo, &request()))
                .await
                .map(drop),
            c.finish_workspace(finish_req(&a.id, &sub, &a.base, repo))
                .await
                .map(drop),
            c.merge_workspaces(merge).await.map(drop),
        ];
        for refused in refused {
            let refused = refused.expect_err("another spelling was accepted");
            assert_eq!(refused.code(), Code::InvalidArgument, "{repo}: {refused}");
        }
    }
    assert!(
        !a.exists(".sub-agents"),
        "a refused call made the workspace folder"
    );
    a.end().await;
}

#[tokio::test]
async fn a_filter_in_the_worktrees_own_config_never_runs() {
    let Some(a) = Agent::start(&FILTERED).await else {
        return;
    };
    let (one, two) = (new_agent(), new_agent());
    a.prepare(&one).await;
    a.prepare(&two).await;
    let head = a.commit(&ws(&one), "one.txt", "one");
    a.git("repo", "config extensions.worktreeConfig true");
    let dirs = [ws(&one), ws(&two)];
    let dirs = [dirs[0].as_str(), dirs[1].as_str()];
    let marker = arm(&a, &dirs, "--worktree", &["filter.mark.clean"], "exec cat");
    for dir in dirs {
        touch_all(&a, dir);
    }
    assert!(
        !a.finish(&two, &a.base).await.kept,
        "the unchanged workspace was kept"
    );
    assert!(a.finish(&one, &a.base).await.kept);
    let merged = a.merge(&[(&one, &head)]).await;
    assert_eq!(outcomes(&merged), [Merged]);
    assert!(!a.exists(&ws(&one)), "the merged folder stayed");
    not_run(&a, &marker);
    a.end().await;
}

#[tokio::test]
async fn a_config_answer_too_long_to_read_whole_is_refused() {
    let Some(a) = plain().await else { return };
    a.git(
        "repo",
        &format!("config filter.big.clean {}", "x".repeat(11_000)),
    );
    let sub = new_agent();
    is_refused(a.try_prepare(&sub, &request()).await);
    assert!(!a.exists(&ws(&sub)), "the workspace was made");
    assert_eq!(a.branch(&sub), None, "the branch was made");
    is_refused(a.try_merge("main", &[(&sub, "")], &request()).await);
    a.end().await;
}
