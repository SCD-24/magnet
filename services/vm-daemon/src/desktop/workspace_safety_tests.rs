//! Tests that no agent-controlled code runs in a workspace unit and that a finish never deletes
//! unmerged work: the fixed `PATH`, the config probe and its overrides before every checkout
//! and status, the three conditions of a removal, and the one spelling of a repository.

use super::end::STATUS;
use super::filters::overrides;
use super::target::repo_rel;
use super::tests::{
    git, kept, made, probe, Ended, Fixture, BRANCH, BRANCH_REF, GONE, NO_FILTERS, OTHER_SHA, SHA,
};
use super::{WorkspaceError, UNIT_PATH};

const REFUSED: WorkspaceError = WorkspaceError::Refused;
/// The note line devflow ends a cut answer with.
const NOTE: &str = "3 items left out; full output: /home/u/.devflow/repo-0123abcd/logs/git.txt\n";

/// One finish that keeps: HEAD's answer (exit, text), the branch's commit, the status; then the
/// `head_sha` answered and how many units ran.
type KeptCase<'a> = ((i32, &'a str), &'a str, &'a str, &'a str, usize);

/// A probe answer naming `keys`, in devflow's output form: one newline after the last NUL.
fn answer(keys: &[&str]) -> String {
    let entries = keys.iter().map(|key| format!("{key}\nvalue\0"));
    format!(
        "core.repositoryformatversion\n0\0{}\n",
        entries.collect::<String>()
    )
}

/// The arguments that make the filter `name` harmless, as they stand in a command line.
fn neutral(name: &str) -> String {
    format!(
        "-c filter.{name}.clean=cat -c filter.{name}.smudge=cat -c filter.{name}.process= -c \
         filter.{name}.required=false"
    )
}

fn status_line() -> String {
    STATUS.join(" ")
}

/// A fixture whose workspace exists, with HEAD on its branch and the branch at the base.
fn at_base() -> Fixture {
    let f = Fixture::with_workspace();
    f.reply(1, 0, &format!("{BRANCH_REF}\n"));
    f.reply(2, 0, &format!("{SHA}\n"));
    f
}

/// A prepare whose probe (unit 3) answers `stdout` with exit `status`; what it said and ran.
async fn prepare_probed(status: i32, stdout: &str) -> (Result<(), WorkspaceError>, Vec<String>) {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.reply(3, status, stdout);
    let said = f.prepare("~/repo", "main").await.map(drop);
    (said, f.ran())
}

fn deletes(line: &str) -> bool {
    line.contains(" worktree remove ") || line.contains(" update-ref ")
}

#[tokio::test]
async fn the_unit_line_carries_the_fixed_path_after_the_sandbox_s_path() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.prepare("~/repo", "main").await.unwrap();
    let calls = f.host.calls();
    assert_eq!(calls.len(), 5);
    for call in calls {
        let is_path = |a: &&String| a.starts_with("Environment=PATH=");
        let paths: Vec<&String> = call.args.iter().filter(is_path).collect();
        let agent_s = format!("Environment=PATH={}/.local/bin:", f.home);
        assert_eq!(
            (paths.len(), paths[1].as_str()),
            (2, UNIT_PATH),
            "{paths:?}"
        );
        assert!(
            paths[0].starts_with(&agent_s),
            "the last one wins: {paths:?}"
        );
    }
    assert_eq!(UNIT_PATH, "Environment=PATH=/usr/local/bin:/usr/bin:/bin");
}

#[tokio::test]
async fn the_filters_the_config_names_are_overridden_before_worktree_add_and_status() {
    let named = answer(&[
        "filter.big.clean",
        "filter.x-y.process",
        "filter.big.smudge",
    ]);
    let front = format!("{NO_FILTERS} {} {}", neutral("big"), neutral("x-y"));
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    f.reply(3, 0, &named);
    f.prepare("~/repo", "main").await.unwrap();
    let (dir, repo) = (f.dir(), f.repo());
    let add = format!("{front} worktree add -b {BRANCH} {dir} {SHA}");
    assert_eq!(f.ran()[2..4], [probe(&repo), git(&repo, &add)]);

    let f = at_base();
    f.reply(3, 0, &named);
    f.reply(4, 0, " M f\n");
    assert_eq!(f.finish("~/repo").await, Ok(kept(SHA)));
    let dir = f.dir();
    let expected = [
        probe(&dir),
        git(&dir, &format!("{front} {}", status_line())),
    ];
    assert_eq!(f.ran()[2..], expected);
}

#[tokio::test]
async fn a_filter_name_outside_the_form_or_a_merge_driver_is_refused_and_nothing_runs_after() {
    let long = format!("filter.{}.clean", "n".repeat(65));
    let many: Vec<String> = (0..17).map(|n| format!("filter.f{n}.clean")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    let bad: [&[&str]; 9] = [
        &["filter.a=b.clean"],
        &["filter.a b.clean"],
        &["filter.a.b.clean"],
        &["filter..clean"],
        &["filter.clean"],
        &[&long],
        &many,
        &["merge.x.driver"],
        &["merge.ff", "merge.a.b.driver"],
    ];
    for keys in bad {
        let (said, ran) = prepare_probed(0, &answer(keys)).await;
        assert_eq!((said, ran.len()), (Err(REFUSED), 3), "{keys:?}");
    }
    let longest = format!("filter.{}.clean", "n".repeat(64));
    let ok: [&[&str]; 4] = [&["merge.ff"], &["merge.driver"], &[&longest], &many[..16]];
    for keys in ok {
        let (said, ran) = prepare_probed(0, &answer(keys)).await;
        assert_eq!((said, ran.len()), (Ok(()), 5), "{keys:?}");
    }
}

#[tokio::test]
async fn a_cut_probe_answer_is_refused() {
    // The host's cap: what is left ends in NUL and reads well, so only the flag refuses it.
    let over_the_cap = "a.b\n123\0".repeat(8193);
    assert!(overrides(&over_the_cap.as_bytes()[..64 * 1024], false).is_ok());
    let cut_by_devflow = format!("filter.big.clean\nvalue\0{NOTE}");
    let not_utf8 = "core.x\n\u{FFFD}\0\n";
    for stdout in [&over_the_cap, &cut_by_devflow, NOTE, not_utf8, "core.x\n0"] {
        let (said, ran) = prepare_probed(0, stdout).await;
        let shown = &stdout[..stdout.len().min(40)];
        assert_eq!((said, ran.len()), (Err(REFUSED), 3), "{shown:?}");
    }
    assert_eq!(overrides(b"core.x\n0\0\n", true), Err(REFUSED));
    assert_eq!(overrides(b"core.x\n\xff\0\n", false), Err(REFUSED));
}

#[test]
fn a_probe_answer_reads_the_same_with_and_without_devflow_s_newline() {
    let with = answer(&["filter.big.clean"]);
    let without = with.strip_suffix('\n').unwrap();
    let read = overrides(with.as_bytes(), false).unwrap();
    assert_eq!(overrides(without.as_bytes(), false), Ok(read.clone()));
    assert_eq!(read.join(" "), format!("{NO_FILTERS} {}", neutral("big")));
    // Exactly one newline is devflow's: a second one is not.
    assert_eq!(
        overrides(format!("{with}\n").as_bytes(), false),
        Err(REFUSED)
    );
    assert_eq!(overrides(b"", false).unwrap().join(" "), NO_FILTERS);
}

#[tokio::test]
async fn a_failed_probe_ends_the_call_and_nothing_runs_after_it() {
    for (status, error) in [(1, REFUSED), (2, REFUSED), (3, WorkspaceError::NoGit)] {
        let (said, ran) = prepare_probed(status, "").await;
        assert_eq!((said, ran.len()), (Err(error), 3), "{status}");
    }
    // The probe before the status (unit 3), then the one before the removal (unit 5).
    for unit in [3, 5] {
        let f = at_base();
        f.reply(unit, 1, "");
        assert_eq!(f.finish("~/repo").await, Err(REFUSED));
        let ran = f.ran();
        assert_eq!(ran.len(), unit as usize, "{ran:?}");
        assert!(!ran.iter().any(|line| deletes(line)), "{ran:?}");
    }
}

#[tokio::test]
async fn finish_removes_a_clean_worktree_on_its_branch_at_the_base_then_its_branch() {
    let f = at_base();
    // A filter only the worktree's own config names: the probe of the workspace folder sees it.
    f.reply(5, 0, &answer(&["filter.wt.clean"]));
    assert_eq!(f.finish("~/repo").await, GONE);
    let (dir, repo) = (f.dir(), f.repo());
    let remove = format!("{NO_FILTERS} {} worktree remove {dir}", neutral("wt"));
    let expected = [
        git(&dir, "symbolic-ref HEAD"),
        git(
            &repo,
            &format!("rev-parse --verify {BRANCH_REF}^{{commit}}"),
        ),
        probe(&dir),
        git(&dir, &format!("{NO_FILTERS} {}", status_line())),
        probe(&dir),
        git(&repo, &remove),
        git(
            &repo,
            &format!("update-ref --no-deref -d {BRANCH_REF} {SHA}"),
        ),
    ];
    assert_eq!(f.ran(), expected);
}

#[tokio::test]
async fn finish_keeps_a_worktree_unless_all_three_conditions_hold() {
    let on_branch = format!("{BRANCH_REF}\n");
    let (base, ahead) = (format!("{SHA}\n"), format!("{OTHER_SHA}\n"));
    let cases: [KeptCase; 7] = [
        // (a) HEAD detached with commits of its own: the branch's commit is the answer.
        ((1, ""), &base, "", SHA, 2),
        // (b) a commit on the branch, then `checkout --detach <base>`: the case that lost work.
        ((1, ""), &ahead, "", OTHER_SHA, 2),
        // (c) HEAD on another branch, or on something with the short name.
        ((0, "refs/heads/main\n"), &base, "", SHA, 2),
        ((0, "sub/01bx5zzkbkactav9wevgemmvrz\n"), &base, "", SHA, 2),
        (
            (0, "refs/tags/sub/01bx5zzkbkactav9wevgemmvrz\n"),
            &base,
            "",
            SHA,
            2,
        ),
        // The branch moved while HEAD is on it.
        ((0, &on_branch), &ahead, "", OTHER_SHA, 2),
        // (e) a dirty folder.
        ((0, &on_branch), &base, "?? new\n", SHA, 4),
    ];
    for ((exit, head), branch, status, answer, units) in cases {
        let f = Fixture::with_workspace();
        f.reply(1, exit, head);
        f.reply(2, 0, branch);
        f.reply(4, 0, status);
        assert_eq!(f.finish("~/repo").await, Ok(kept(answer)), "{head:?}");
        let ran = f.ran();
        assert_eq!(ran.len(), units, "{ran:?}");
        assert!(!ran.iter().any(|line| deletes(line)), "{ran:?}");
    }
}

#[tokio::test]
async fn finish_treats_a_git_that_fails_as_a_condition_that_does_not_hold() {
    // The status fails: kept.
    let f = at_base();
    f.reply(4, 1, "");
    assert_eq!(f.finish("~/repo").await, Ok(kept(SHA)));
    assert_eq!(f.ran().len(), 4);
    // The branch is gone: kept with the folder's HEAD.
    let f = Fixture::with_workspace();
    f.reply(1, 0, &format!("{BRANCH_REF}\n"));
    f.reply(2, 1, "");
    f.reply(3, 0, &format!("{OTHER_SHA}\n"));
    assert_eq!(f.finish("~/repo").await, Ok(kept(OTHER_SHA)));
    assert_eq!(f.ran()[2..], [git(&f.dir(), "rev-parse HEAD")]);
    // A commit arrived before the compare-and-swap: the branch stays and is the answer.
    let f = at_base();
    f.reply(7, 1, "");
    f.reply(8, 0, &format!("{OTHER_SHA}\n"));
    assert_eq!(f.finish("~/repo").await, Ok(kept(OTHER_SHA)));
    assert_eq!(f.ran().len(), 8);
    // A timeout is a timeout, whichever command it hits.
    for unit in [1, 2, 4] {
        let f = at_base();
        f.script(unit, None, "");
        assert_eq!(f.finish("~/repo").await, Err(WorkspaceError::TimedOut));
        assert_eq!(f.ran().len(), unit as usize);
    }
}

#[tokio::test]
async fn finish_of_a_missing_folder_keeps_a_branch_that_has_commits() {
    let asked = |f: &Fixture| {
        git(
            &f.repo(),
            &format!("rev-parse --verify {BRANCH_REF}^{{commit}}"),
        )
    };
    // (f) the branch is ahead: its commits stay in sight.
    let f = Fixture::new();
    f.reply(1, 0, &format!("{OTHER_SHA}\n"));
    assert_eq!(f.finish("~/repo").await, Ok(kept(OTHER_SHA)));
    assert_eq!(f.ran(), [asked(&f)]);
    // The branch is at the base: it is deleted by compare-and-swap.
    let f = Fixture::new();
    f.reply(1, 0, &format!("{SHA}\n"));
    assert_eq!(f.finish("~/repo").await, GONE);
    let delete = git(
        &f.repo(),
        &format!("update-ref --no-deref -d {BRANCH_REF} {SHA}"),
    );
    assert_eq!(f.ran(), [asked(&f), delete]);
    // No branch: already ended, nothing is deleted.
    let f = Fixture::new();
    assert_eq!(f.finish("~/repo").await, GONE);
    assert_eq!(f.ran(), [asked(&f)]);
}

#[tokio::test]
async fn no_command_names_the_short_branch_as_a_revision_or_forces_a_removal() {
    let f = Fixture::new();
    f.reply(2, 0, &format!("{SHA}\n"));
    assert_eq!(
        f.prepare("~/repo", "main").await,
        Ok(made("worktree", BRANCH, SHA))
    );
    f.reply(6, 0, &format!("{BRANCH_REF}\n"));
    f.reply(7, 0, &format!("{SHA}\n"));
    let ended: Ended = f.finish("~/repo").await;
    let ran = f.ran();
    assert_eq!((ended, ran.len()), (GONE, 12), "{ran:?}");
    let add = format!(" worktree add -b {BRANCH} ");
    // The git commands; the two others read and write the marker.
    let ran: Vec<&String> = ran.iter().filter(|l| l.contains(" git -- ")).collect();
    assert_eq!(ran.len(), 10);
    for line in &ran {
        // (g) a tag named `sub/<id>` cannot be meant: only `worktree add -b` has the short name.
        let short = line.replace(BRANCH_REF, "").replace(&add, "");
        assert!(!short.contains(BRANCH), "{line}");
        // (h)
        for word in ["branch -D", "branch -d", "--force"] {
            assert!(!line.contains(word), "{line}");
        }
        let status = line.contains(" status ");
        assert!(
            !status || line.ends_with(" status --porcelain --ignore-submodules=all"),
            "{line}"
        );
    }
    assert_eq!(ran.iter().filter(|l| l.contains(&add)).count(), 1);
    assert_eq!(ran.iter().filter(|l| l.contains(" status ")).count(), 1);
    for source in [
        include_str!("workspace.rs"),
        include_str!("workspace_end.rs"),
    ] {
        for word in ["\"branch\"", "\"-D\"", "\"--force\"", "\"--short\""] {
            assert!(!source.contains(word), "{word}");
        }
    }
}

/// The shared cases of the one repo rule: each has `repo`, `ok`, `why` and, where the rule refuses
/// and the daemon still accepts, `daemon_ok`.
const SPAWN_REPO_VECTORS: &str =
    include_str!("../../../../packages/runtime-contracts/src/spawn-repo.vectors.json");

#[test]
fn a_repository_follows_every_shared_vector() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(SPAWN_REPO_VECTORS).unwrap();
    assert_ne!(cases.len(), 0);
    for case in cases {
        let repo = case["repo"].as_str().unwrap();
        let ok = case["ok"].as_bool().unwrap();
        let daemon_ok = case["daemon_ok"].as_bool().unwrap_or(false);
        let accepted = repo_rel(repo).is_ok_and(|rel| rel.is_some());
        assert_eq!(accepted, ok || daemon_ok, "{case}");
    }
}

#[test]
fn a_repository_has_one_spelling() {
    for rel in ["repo", "a/b", ".config/x", "a.b/..c", "...", "-x"] {
        assert_eq!(repo_rel(&format!("~/{rel}")), Ok(Some(rel)));
    }
    assert_eq!(repo_rel(""), Ok(None));
    let long = format!("~/{}", "r".repeat(1025));
    let refused = "~|~/|~/a/|~/a//b|~//a|~/./a|~/a/.|~/a/./b|~/.|~/..|~/a/..|~/../a|repo|/repo|\
                   ~a|~/a b|~/a\tb|~/a\nb|~/a\\b|~/a:b|~/a,b|~/a\0b";
    for path in refused.split('|').chain([long.as_str()]) {
        assert!(
            matches!(repo_rel(path), Err(WorkspaceError::Invalid(_))),
            "{path:?}"
        );
    }
}
