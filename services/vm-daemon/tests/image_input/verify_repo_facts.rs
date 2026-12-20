use guard_proto::vmdaemon::v1::{RepoFactsRequest, RepoFactsResponse};
use serde_json::Value;
use tokio::sync::Mutex;

use super::verify_scripts::end;
use super::workspaces::{plain, Agent, REPO};
use super::*;

static ONE_CALL: Mutex<()> = Mutex::const_new(());

fn request(a: &Agent, base: &str) -> RepoFactsRequest {
    RepoFactsRequest {
        agent_id: a.id.clone(),
        repo_path: REPO.into(),
        branch: "main".into(),
        base_sha: base.into(),
        want_changes: true,
        want_secrets: true,
        ..RepoFactsRequest::default()
    }
}

async fn facts(a: &Agent, req: RepoFactsRequest) -> Result<RepoFactsResponse, Status> {
    let _turn = ONE_CALL.lock().await;
    let facts = a.rt().await.repo_facts(req).await;
    facts.map(tonic::Response::into_inner)
}

async fn facts_ok(a: &Agent, req: RepoFactsRequest) -> RepoFactsResponse {
    let facts = facts(a, req).await;
    facts.unwrap_or_else(|e| panic!("RepoFacts failed: {e}"))
}

async fn with_package(extra: &[(&str, &str)]) -> Option<(Agent, String)> {
    let a = plain().await?;
    for (file, content) in extra {
        a.write(&format!("repo/{file}"), content);
    }
    let head = a.commit("repo", "package.json", "{}");
    Some((a, head))
}

fn other_commit(a: &Agent, parent: &str) -> String {
    let empty = a.git("repo", "hash-object -t tree /dev/null");
    a.git("repo", &format!("commit-tree {empty} -p {parent} -m other"))
}

fn plant(a: &Agent) -> String {
    let script = format!("#!/bin/sh\ntouch {}/mark.ran\ncat\n", a.home);
    a.write("mark.sh", &script);
    a.sh("chmod 755 mark.sh").must("make the script executable");
    let proof = "./mark.sh </dev/null >/dev/null && test -e mark.ran && rm mark.ran";
    a.sh(proof)
        .must("the marker script runs and leaves its marker");
    "mark.ran".into()
}

fn not_run(a: &Agent, marker: &str) {
    assert!(!a.exists(marker), "an agent-planted program ran ({marker})");
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|e| panic!("not JSON ({e}): {text}"))
}

fn refused(err: &Status, message: &str) {
    assert_eq!(err.code(), Code::FailedPrecondition, "{err}");
    assert_eq!(err.message(), message);
}

#[tokio::test]
async fn the_facts_of_a_real_repository_and_of_a_folder_that_is_none() {
    let Some((a, head)) = with_package(&[]).await else {
        return;
    };
    let got = facts_ok(&a, request(&a, &a.base)).await;
    assert_eq!(got.head_sha, head);
    assert!(got.base_is_ancestor, "{got:?}");
    assert_eq!(got.remote_base_sha, "");
    assert_eq!((got.changes_exit, got.secrets_exit), (0, 0), "{got:?}");
    let changes = json(&got.changes_json);
    assert_eq!(changes["data"]["checkFiles"], json(r#"["package.json"]"#));
    assert_eq!(json(&got.secrets_json)["data"]["findings"], json("[]"));

    a.sh("mkdir notrepo").must("make a folder");
    let mut req = request(&a, &a.base);
    req.repo_path = "~/notrepo".into();
    refused(&facts(&a, req).await.unwrap_err(), "repo_refused");
    end(a).await;
}

#[tokio::test]
async fn a_replace_ref_does_not_change_the_changes() {
    let Some((a, head)) = with_package(&[]).await else {
        return;
    };
    let before = facts_ok(&a, request(&a, &a.base)).await;
    let other = other_commit(&a, &a.base);
    a.git("repo", &format!("replace -f {head} {other}"));
    let after = facts_ok(&a, request(&a, &a.base)).await;
    assert_eq!(after.head_sha, head);
    assert_eq!(after.changes_json, before.changes_json);
    end(a).await;
}

#[tokio::test]
async fn a_diff_external_command_does_not_run() {
    let Some((a, head)) = with_package(&[]).await else {
        return;
    };
    let before = facts_ok(&a, request(&a, &a.base)).await;
    let marker = plant(&a);
    a.git("repo", &format!("config diff.external {}/mark.sh", a.home));
    let after = facts_ok(&a, request(&a, &a.base)).await;
    assert_eq!(
        (after.head_sha, after.changes_json),
        (head, before.changes_json)
    );
    not_run(&a, &marker);
    end(a).await;
}

#[tokio::test]
async fn a_textconv_driver_does_not_run() {
    let Some((a, head)) = with_package(&[(".gitattributes", "* diff=mark")]).await else {
        return;
    };
    let before = facts_ok(&a, request(&a, &a.base)).await;
    let marker = plant(&a);
    a.git(
        "repo",
        &format!("config diff.mark.textconv {}/mark.sh", a.home),
    );
    let after = facts_ok(&a, request(&a, &a.base)).await;
    assert_eq!(
        (after.head_sha, after.changes_json),
        (head, before.changes_json)
    );
    not_run(&a, &marker);
    end(a).await;
}

#[tokio::test]
async fn a_grafts_file_is_refused() {
    let Some((a, head)) = with_package(&[]).await else {
        return;
    };
    facts_ok(&a, request(&a, &a.base)).await;
    a.write("repo/.git/info/grafts", &format!("{head} {}\n", a.base));
    refused(
        &facts(&a, request(&a, &a.base)).await.unwrap_err(),
        "repo_grafts",
    );
    end(a).await;
}

#[tokio::test]
async fn ancestors_are_true_in_the_heads_history_and_false_outside_it() {
    let Some((a, _head)) = with_package(&[]).await else {
        return;
    };
    let side = other_commit(&a, &a.base);
    a.git("repo", &format!("update-ref refs/heads/side {side}"));
    let mut req = request(&a, &a.base);
    req.ancestor_shas = vec![a.base.clone(), side];
    let got = facts_ok(&a, req).await;
    assert_eq!(got.ancestors, [true, false], "{got:?}");
    end(a).await;
}

#[tokio::test]
async fn the_origin_url_and_the_merge_base_with_the_remote_base_come_back() {
    let Some((a, head)) = with_package(&[]).await else {
        return;
    };
    let remote = other_commit(&a, &a.base);
    a.git(
        "repo",
        &format!("update-ref refs/remotes/origin/main {remote}"),
    );
    a.git("repo", "remote add origin https://example.org/repo.git");
    let mut req = request(&a, &head);
    req.base_ref = "main".into();
    let got = facts_ok(&a, req).await;
    assert_eq!(got.origin_url, "https://example.org/repo.git");
    assert_eq!(got.remote_base_sha, remote);
    assert_eq!(got.changes_base_sha, a.base, "not the merge base: {got:?}");
    assert!(got.base_is_ancestor && !got.base_on_remote_base, "{got:?}");
    end(a).await;
}
