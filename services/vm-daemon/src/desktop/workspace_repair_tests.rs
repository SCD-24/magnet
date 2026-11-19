//! Tests of the workspace idempotency: the marker, the repair of a lost marker, and the lock
//! that serialises the calls for one workspace.

use std::sync::{Arc, Mutex};

use serde_json::json;

use super::super::session_tests::AGENT;
use super::tests::{git, made, marker_json, Fixture, BRANCH, BRANCH_REF, ID, OTHER_SHA, SHA, SUB};
use super::{locked, WorkspaceError, LOCKS};
use crate::host::LimitedReply;

/// Scripts units 2 to 4 of a prepare that finds the folder: the base, then its HEAD and the
/// full ref of its branch.
fn found(f: &Fixture, head: &str, branch: &str) {
    f.reply(2, 0, &format!("{SHA}\n"));
    f.reply(3, 0, &format!("{head}\n"));
    f.reply(4, 0, &format!("refs/heads/{branch}\n"));
}

#[tokio::test]
async fn a_known_request_answers_its_marker_and_runs_no_git() {
    let f = Fixture::new();
    f.reply(1, 0, &marker_json(SHA).to_string());
    let worktree = made("worktree", BRANCH, SHA);
    assert_eq!(f.prepare("~/repo", "main").await, Ok(worktree));
    assert_eq!(f.ran().len(), 1, "only the marker is read");
}

#[tokio::test]
async fn a_marker_that_is_not_this_workspace_s_answer_is_ignored() {
    let mut other = marker_json(SHA);
    other["path"] = json!("~/.sub-agents/01bx5zzkbkactav9wevgemmvrx");
    for forged in [marker_json("main"), other, json!("x")] {
        let f = Fixture::new();
        f.reply(1, 0, &forged.to_string());
        f.reply(2, 0, &format!("{OTHER_SHA}\n"));
        let made = f.prepare("~/repo", "main").await.unwrap();
        assert_eq!(made.base_sha, OTHER_SHA, "{forged}");
        assert_eq!(f.ran().len(), 5);
    }
}

#[tokio::test]
async fn a_lost_marker_of_a_worktree_at_the_base_is_written_again_and_nothing_is_added() {
    let f = Fixture::with_workspace();
    found(&f, SHA, BRANCH);
    let worktree = made("worktree", BRANCH, SHA);
    assert_eq!(f.prepare("~/repo", "main").await, Ok(worktree));
    let (dir, repo, ran) = (f.dir(), f.repo(), f.ran());
    let expected = [
        git(&repo, "rev-parse --verify main^{commit}"),
        git(&dir, "rev-parse HEAD"),
        git(&dir, "symbolic-ref HEAD"),
    ];
    assert_eq!((&ran[1..4], ran.len()), (&expected[..], 5));
    let written = ran[4].rsplit(' ').next().unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(written).unwrap(),
        marker_json(SHA)
    );
}

#[tokio::test]
async fn after_a_failed_marker_write_the_retry_answers_the_same_and_adds_nothing() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.reply(5, 1, "");
    let failed = f.prepare("~/repo", "main").await;
    assert!(
        matches!(failed, Err(WorkspaceError::Desktop(_))),
        "{failed:?}"
    );
    f.reply(6, 1, "");
    f.reply(7, 0, &format!("{SHA}\n"));
    f.reply(8, 0, &format!("{SHA}\n"));
    f.reply(9, 0, &format!("{BRANCH_REF}\n"));
    let retried = f.prepare("~/repo", "main").await;
    assert_eq!(retried, Ok(made("worktree", BRANCH, SHA)));
    let ran = f.ran();
    let adds = ran.iter().filter(|line| line.contains(" worktree add "));
    assert_eq!((adds.count(), ran.len()), (1, 10), "{ran:?}");
}

#[tokio::test]
async fn a_folder_that_is_not_the_worktree_at_the_base_is_not_taken_for_it() {
    let add = format!("worktree add -b {BRANCH} ");
    for (head, branch) in [(OTHER_SHA, BRANCH), (SHA, "main"), (SHA, "")] {
        let f = Fixture::with_workspace();
        found(&f, head, branch);
        if head != SHA {
            // The branch is not asked for then: unit 4 is the probe before the add.
            f.reply(4, 0, "");
        }
        assert!(f.prepare("~/repo", "main").await.is_ok());
        let adds = f.ran().iter().filter(|line| line.contains(&add)).count();
        assert_eq!(adds, 1, "the add decides: {head} {branch:?}");
    }
    // A git that fails in the folder says the same; the add then decides.
    for status in [1, 2] {
        let f = Fixture::with_workspace();
        f.reply(2, 0, &format!("{SHA}\n"));
        f.reply(3, status, "");
        assert!(f.prepare("~/repo", "main").await.is_ok());
        assert!(f.ran()[4].contains(&add), "{:?}", f.ran());
    }
}

#[tokio::test]
async fn a_timeout_while_looking_at_the_folder_is_a_timeout() {
    let f = Fixture::with_workspace();
    f.reply(2, 0, &format!("{SHA}\n"));
    let hangs = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    let unit = format!("systemd-run --unit=magnet-ws-{ID}-3 ");
    f.host.reply_limited(&unit, hangs);
    assert_eq!(
        f.prepare("~/repo", "main").await,
        Err(WorkspaceError::TimedOut)
    );
    assert_eq!(f.ran().len(), 3, "nothing is added");
}

#[tokio::test]
async fn two_prepares_of_one_workspace_run_one_after_the_other_and_answer_the_same() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.reply(6, 1, "");
    f.reply(7, 0, &format!("{SHA}\n"));
    f.reply(8, 0, &format!("{SHA}\n"));
    f.reply(9, 0, &format!("{BRANCH_REF}\n"));
    let first = f.m.prepare_workspace(AGENT, SUB, "~/repo", "main", "req-a");
    let second = f.m.prepare_workspace(AGENT, SUB, "~/repo", "main", "req-b");
    let (first, second) = tokio::join!(first, second);
    assert_eq!(first, Ok(made("worktree", BRANCH, SHA)));
    assert_eq!(second, first);
    let ran = f.ran();
    let cats: Vec<usize> = (0..ran.len())
        .filter(|n| ran[*n].starts_with("/bin/cat "))
        .collect();
    assert_eq!((cats, ran.len()), (vec![0, 5], 10), "{ran:?}");
    let adds = ran.iter().filter(|line| line.contains(" worktree add "));
    assert_eq!(adds.count(), 1, "the second call adds nothing");
    assert!(ran[4].contains("/req-a ") && ran[9].contains("/req-b "));
}

#[tokio::test]
async fn a_finish_waits_for_the_prepare_of_the_same_workspace() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.reply(6, 0, &format!("{BRANCH_REF}\n"));
    f.reply(7, 0, &format!("{SHA}\n"));
    let prepare = f.m.prepare_workspace(AGENT, SUB, "~/repo", "main", "req-a");
    let finish = f.m.finish_workspace(AGENT, SUB, SHA, "~/repo");
    let (made, ended) = tokio::join!(prepare, finish);
    assert!(made.is_ok() && ended.is_ok(), "{made:?} {ended:?}");
    let ran = f.ran();
    assert!(
        ran[4].starts_with("/bin/sh -c "),
        "the marker is written first: {ran:?}"
    );
    assert_eq!(ran[5], git(&f.dir(), "symbolic-ref HEAD"));
    assert_eq!(
        ran.len(),
        12,
        "the finish saw the finished worktree and removed it"
    );
}

#[tokio::test]
async fn the_lock_is_per_key_and_is_forgotten_when_free() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let work = |name: &'static str| {
        let log = log.clone();
        async move {
            log.lock().unwrap().push(format!("{name} in"));
            tokio::task::yield_now().await;
            log.lock().unwrap().push(format!("{name} out"));
        }
    };
    let key = |k: &str| format!("lock-test-{k}");
    tokio::join!(
        locked(key("a"), work("a1")),
        locked(key("a"), work("a2")),
        locked(key("b"), work("b"))
    );
    let log = log.lock().unwrap().clone();
    let at = |entry: &str| log.iter().position(|e| e == entry).unwrap();
    assert!(
        at("a1 out") < at("a2 in"),
        "one key never interleaves: {log:?}"
    );
    assert!(
        at("b in") < at("a1 out"),
        "another key does not wait: {log:?}"
    );
    let left = LOCKS.lock().unwrap();
    assert!(
        !left.keys().any(|k| k.starts_with("lock-test-")),
        "{left:?}"
    );
}
