use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::super::end::STATUS;
use super::super::tests::{git, probe, Fixture, NO_FILTERS};
use super::super::WorkspaceError;
use super::parse::{conflict_of, tree_of};
use super::tests::{answer, branch_ref, id, line, plays, stored, Play, NOTE, REFUSED, SUBS};
use super::{BranchOutcome, TargetOutcome};
use crate::host::{Cmd, Host, HostError, Limited, Limits, Output};
use BranchOutcome::{Conflict, Failed, Merged, Missing, Skipped, Uncommitted};
use TargetOutcome::{Busy, Unchanged, Updated};

const TIMED_OUT: WorkspaceError = WorkspaceError::TimedOut;
const TARGET_STATUS: &str = " status --porcelain --untracked-files=no --ignore-submodules=all";

struct SlowHost {
    host: Arc<dyn Host>,
    takes: Vec<u64>,
    seen: AtomicUsize,
}

#[async_trait]
impl Host for SlowHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.host.run(cmd).await
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        let n = self.seen.fetch_add(1, Ordering::SeqCst);
        let took = self.takes.get(n).copied().unwrap_or(0);
        tokio::time::advance(Duration::from_secs(took)).await;
        self.host.run_limited(cmd, limits).await
    }

    fn exists(&self, path: &str) -> bool {
        self.host.exists(path)
    }
}

fn slow(takes: &[u64]) -> Fixture {
    let (takes, seen) = (takes.to_vec(), AtomicUsize::new(0));
    Fixture::over(|host| Arc::new(SlowHost { host, takes, seen }))
}

fn allowed(f: &Fixture) -> Vec<u64> {
    let limits = f.host.limits();
    limits.iter().map(|l| l.timeout.as_secs()).collect()
}

fn two_branches(f: &Fixture) -> Play {
    let [old, a, b, tree, made] = ['a', 'b', 'c', 'd', 'e'].map(id);
    let mut play = Play::start(f, &old, "main");
    fs::create_dir_all(play.dir(0)).unwrap();
    fs::create_dir_all(play.dir(1)).unwrap();
    play.branch(0, &a).committed(0).ahead(&a, &old);
    play.branch(1, &b).committed(1);
    play.merge_tree(&a, &b, &line(&tree));
    play.commit_tree(1, [&tree, &a, &b, &made]).forward(&made);
    play.removed(0, true, &a, &made).removed(1, true, &b, &made);
    play
}

#[tokio::test(start_paused = true)]
async fn two_branches_merge_in_order_then_the_target_moves_once_and_only_then_they_are_removed() {
    let f = Fixture::new();
    let play = two_branches(&f);
    let said = answer(Updated, &id('e'), &[Merged, Merged]);
    plays(&f, &play, &["", ""], said).await;
    let lines = play.lines();
    let first = |word: &str| lines.iter().position(|line| line.contains(word)).unwrap();
    let (made, moved) = (first(" commit-tree "), first(" merge --ff-only "));
    assert!(made < moved && moved < first(" worktree remove "));
    assert!(lines[made].contains(&format!(" -p {} -p {} -m ", id('b'), id('c'))));
    let forwards = lines.iter().filter(|line| line.contains(" merge "));
    assert_eq!(forwards.count(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_checked_out_target_with_changes_is_busy_and_nothing_is_merged() {
    let f = Fixture::new();
    let old = id('a');
    let mut play = Play::start(&f, &old, "main");
    play.answering(0, " M file\n");
    let said = answer(Busy, &old, &[Skipped, Skipped]);
    plays(&f, &play, &["", ""], said).await;
    assert!(play.lines()[4].ends_with(TARGET_STATUS));
}

#[tokio::test(start_paused = true)]
async fn a_conflict_leaves_its_branch_alone_and_the_branches_around_it_still_merge() {
    let f = Fixture::new();
    let [old, a, b, c, tree, made] = ['a', 'b', 'c', 'd', 'e', 'f'].map(id);
    let mut play = Play::start(&f, &old, "other");
    fs::create_dir_all(play.dir(1)).unwrap();
    play.branch(0, &a).ahead(&a, &old);
    let conflict = format!("{tree}\nsrc/a.rs\ndocs/b c.md\n");
    play.branch(1, &b).committed(1);
    play.merge_tree(&a, &b, "").answering(1, &conflict);
    play.branch(2, &c).merge_tree(&a, &c, &line(&tree));
    play.commit_tree(2, [&tree, &a, &c, &made])
        .swap(&made, &old);
    play.removed(0, false, &a, &made)
        .removed(2, false, &c, &made);
    let mut merged = answer(Updated, &made, &[Merged, Conflict, Merged]).unwrap();
    merged.results[1].conflict_files = vec!["src/a.rs".to_string(), "docs/b c.md".to_string()];
    plays(&f, &play, &["", "", ""], Ok(merged)).await;
}

#[tokio::test(start_paused = true)]
async fn a_merge_driver_or_a_probe_that_cannot_be_read_refuses_the_call_and_nothing_runs_after() {
    let driver = "core.repositoryformatversion\n0\0merge.x.driver\nrun %A\0\n";
    let cut = format!("filter.big.clean\nvalue\0{NOTE}");
    for (status, said) in [(0, driver), (0, cut.as_str()), (1, ""), (2, "")] {
        let f = Fixture::new();
        let mut play = Play::new(&f);
        play.probed(&f.repo()).answering(status, said);
        plays(&f, &play, &[""], Err(REFUSED)).await;
    }
    let f = Fixture::new();
    let [old, a] = ['a', 'b'].map(id);
    let mut play = Play::start(&f, &old, "other");
    play.branch(0, &a).ancestor(&a, &old, false);
    play.ancestor(&old, &a, false).probed(&f.repo());
    play.answering(0, driver);
    plays(&f, &play, &[""], Err(REFUSED)).await;
}

#[tokio::test(start_paused = true)]
async fn every_command_that_reads_the_tree_follows_a_probe_and_carries_its_overrides() {
    let f = Fixture::new();
    let mut play = two_branches(&f);
    let front = format!(
        " git -- {NO_FILTERS} -c filter.big.clean=cat -c filter.big.smudge=cat -c \
         filter.big.process= -c filter.big.required=false "
    );
    for step in &mut play.steps {
        if step.0.contains(" config -z ") {
            step.2 = "core.repositoryformatversion\n0\0filter.big.clean\nrun\0\n".to_string();
        }
        step.0 = step.0.replace(&format!(" git -- {NO_FILTERS} "), &front);
    }
    let said = answer(Updated, &id('e'), &[Merged, Merged]);
    plays(&f, &play, &["", ""], said).await;
    let (ran, mut guarded) = (f.ran(), 0);
    for (n, line) in ran.iter().enumerate() {
        let words = ["status", "worktree remove", "merge --ff-only", "merge-tree"];
        if !words.iter().any(|word| line.contains(&format!(" {word} "))) {
            assert!(!line.contains(" -c "), "{line}");
            continue;
        }
        let parts: Vec<&str> = line.split(' ').collect();
        let removes = line.contains(" worktree remove ");
        let config_of = parts[if removes { parts.len() - 1 } else { 2 }];
        assert_eq!(ran[n - 1], probe(config_of), "{line}");
        assert!(line.contains(&front), "{line}");
        guarded += 1;
    }
    assert_eq!(guarded, 7);
}

#[tokio::test(start_paused = true)]
async fn a_folder_that_is_not_committed_on_its_own_branch_is_left_alone() {
    let [old, a] = ['a', 'b'].map(id);
    let on_branch = line(&branch_ref(0));
    let short = on_branch.replace("refs/heads/", "");
    let tag = on_branch.replace("/heads/", "/tags/");
    let cases = [
        ((1, ""), None),
        ((0, "refs/heads/main\n"), None),
        ((0, &*short), None),
        ((0, &*tag), None),
        ((0, &*on_branch), Some((0, "?? new\n"))),
        ((0, &*on_branch), Some((0, " M file\n"))),
        ((0, &*on_branch), Some((1, ""))),
    ];
    for (head, status) in cases {
        let f = Fixture::new();
        let mut play = Play::start(&f, &old, "other");
        let (dir, asked) = (play.dir(0), STATUS.join(" "));
        fs::create_dir_all(&dir).unwrap();
        let head_of = git(&dir, "symbolic-ref HEAD");
        play.branch(0, &a).exit(&head_of, head.0, head.1);
        if let Some((exit, said)) = status {
            play.guarded(&dir, &dir, &asked).answering(exit, said);
        }
        plays(&f, &play, &[""], answer(Unchanged, &old, &[Uncommitted])).await;
    }
}

#[tokio::test(start_paused = true)]
async fn no_command_names_a_branch_by_its_short_name_or_can_discard_work() {
    let f = Fixture::new();
    let play = two_branches(&f);
    let said = answer(Updated, &id('e'), &[Merged, Merged]);
    plays(&f, &play, &["", ""], said).await;
    let shorts = SUBS.map(|sub| format!("sub/{}", sub.to_ascii_lowercase()));
    let words = "--force -f -D branch reset checkout clean push fetch";
    for (call, line) in f.host.calls().iter().zip(play.lines()) {
        for arg in &call.args {
            let named = shorts.iter().find(|short| arg.contains(short.as_str()));
            let full = |short: &String| {
                let name = format!("refs/heads/{short}");
                let message = format!("Merge branch '{short}' into main");
                [name.clone(), format!("{name}^{{commit}}"), message].contains(arg)
            };
            assert!(named.is_none_or(full), "{line}");
            assert!(!words.split(' ').any(|word| word == arg), "{line}");
        }
        let merge = call.args.iter().position(|arg| arg == "merge");
        let forward = merge.is_none_or(|n| call.args[n + 1] == "--ff-only");
        assert!(forward, "{line}");
    }
    let merge = include_str!("workspace_merge.rs");
    let branch = include_str!("workspace_merge_branch.rs");
    for word in ["--force", "branch", "reset", "checkout", "clean", "-D"] {
        let quoted = format!("\"{word}\"");
        let found = merge.contains(&quoted) || branch.contains(&quoted);
        assert!(!found, "{word}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_target_checked_out_nowhere_moves_by_one_compare_and_swap_on_the_repository() {
    let [old, a] = ['a', 'b'].map(id);
    let busy = answer(Busy, &old, &[Skipped]);
    for (status, said) in [(0, answer(Updated, &a, &[Merged])), (1, busy)] {
        let f = Fixture::new();
        let mut play = Play::start(&f, &old, "other");
        play.branch(0, &a).ahead(&a, &old).swap(&a, &old);
        if status == 0 {
            play.removed(0, false, &a, &a);
        } else {
            play.answering(1, "");
        }
        plays(&f, &play, &[""], said).await;
        let (lines, repo) = (play.lines(), f.repo());
        let swap = format!("update-ref refs/heads/main {a} {old}");
        assert_eq!(lines[6], git(&repo, &swap));
        let on_repo = |line: &String| line.starts_with(&git(&repo, ""));
        let quiet = |line: &String| !line.contains(" merge ") && !line.contains(" status ");
        assert!(lines.iter().all(|line| on_repo(line) && quiet(line)));
    }
}

#[tokio::test(start_paused = true)]
async fn a_branch_that_is_gone_is_merged_only_when_its_stored_commit_is_in_the_target() {
    let [old, head] = ['a', 'b'].map(id);
    for (known, exit, outcome) in [(true, 0, Merged), (true, 1, Missing), (false, 1, Missing)] {
        let f = Fixture::new();
        let sha = if known { head.as_str() } else { "" };
        let mut play = Play::start(&f, &old, "other");
        play.gone(0);
        if known {
            play.ancestor(sha, &old, exit == 0);
        }
        plays(&f, &play, &[sha], answer(Unchanged, &old, &[outcome])).await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_merge_that_answers_neither_a_tree_nor_a_conflict_fails_the_branch() {
    let [old, a, tree] = ['a', 'b', 'd'].map(id);
    let (clean, short) = (line(&tree), line(&tree[..39]));
    let (paths, cut) = (format!("{tree}\nsrc/a.rs\n"), format!("{tree}\n{NOTE}"));
    let blank = format!("{tree}\n\nsrc/a.rs\n");
    let conflicts = [&*clean, "not-a-tree\nsrc/a.rs\n", &blank, &cut].map(|said| (1, said));
    let cleans = [&*paths, &short, NOTE, ""].map(|said| (0, said));
    let merges = conflicts.into_iter().chain(cleans).chain([(2, "")]);
    let commits = [(1, ""), (0, "made\n"), (0, NOTE)].map(|commit| ((0, &*clean), Some(commit)));
    for (merge, commit) in merges.map(|merge| (merge, None)).chain(commits) {
        let f = Fixture::new();
        let mut play = Play::start(&f, &old, "other");
        play.branch(0, &a).merge_tree(&old, &a, "");
        play.answering(merge.0, merge.1);
        if let Some((status, said)) = commit {
            play.commit_tree(0, [&tree, &old, &a, ""]);
            play.answering(status, said);
        }
        plays(&f, &play, &[""], answer(Unchanged, &old, &[Failed])).await;
    }
}

#[test]
fn the_conflict_paths_are_capped_and_the_unreadable_ones_are_left_out() {
    let (tree, long) = (id('d'), "p".repeat(301));
    let read = |paths: &str| conflict_of(format!("{tree}\n{paths}").as_bytes(), false).unwrap();
    let names = |paths: &[&str]| paths.iter().map(ToString::to_string).collect::<Vec<_>>();
    assert_eq!(read("a\nb c\n"), (names(&["a", "b c"]), false));
    assert_eq!(read(&format!("a\n{NOTE}")), (names(&["a"]), true));
    let fits = &long[..300];
    let odd = format!("\"a\\303\\244\"\nb\tc\nd\u{FFFD}\n{long}\nok\n{fits}\n");
    assert_eq!(read(&odd), (names(&["ok", fits]), true));
    let (paths, cut) = read(&"f\n".repeat(51));
    assert_eq!((paths.len(), paths[49].as_str(), cut), (50, "f", true));
    let whole = format!("{tree}\na\n");
    assert_eq!(conflict_of(whole.as_bytes(), true), None);
    assert_eq!(tree_of(&whole.as_bytes()[..41], true), None);
    assert_eq!(tree_of(&whole.as_bytes()[..41], false), Some(tree));
}

#[tokio::test(start_paused = true)]
async fn a_target_or_a_folder_that_git_will_not_move_or_remove_loses_nothing() {
    let [old, a] = ['a', 'b'].map(id);
    let f = Fixture::new();
    let mut play = Play::start(&f, &old, "main");
    play.branch(0, &a).ahead(&a, &old).forward(&a);
    play.answering(1, "");
    plays(&f, &play, &[""], answer(Busy, &old, &[Skipped])).await;
    let f = Fixture::new();
    let mut play = Play::start(&f, &old, "other");
    let dir = play.dir(0);
    fs::create_dir_all(&dir).unwrap();
    play.branch(0, &a).committed(0).ahead(&a, &old);
    play.swap(&a, &old).ancestor(&a, &a, true);
    play.guarded(&dir, &f.repo(), &format!("worktree remove {dir}"));
    play.answering(1, "");
    plays(&f, &play, &[""], answer(Updated, &a, &[Merged])).await;
}

#[tokio::test(start_paused = true)]
async fn a_command_gets_the_time_left_and_the_target_never_moves_after_the_start_deadline() {
    let [old, a] = ['a', 'b'].map(id);
    let f = slow(&[50; 6]);
    let mut play = Play::start(&f, &old, "other");
    play.branch(0, &a).ahead(&a, &old);
    plays(&f, &play, &[""], Err(TIMED_OUT)).await;
    assert_eq!(allowed(&f), [120, 120, 120, 120, 100, 50]);
    let f = slow(&[35, 35, 35, 35, 35, 35, 35, 35, 20]);
    let mut play = Play::start(&f, &old, "main");
    play.branch(0, &a).ahead(&a, &old).probed(&f.repo());
    plays(&f, &play, &[""], Err(TIMED_OUT)).await;
    assert_eq!(allowed(&f)[7..], [55, 20]);
    assert!(!fs::exists(stored(&f)).unwrap());
}

#[tokio::test(start_paused = true)]
async fn a_move_started_before_the_deadline_is_answered_however_slow_the_clean_up_is() {
    let [old, a] = ['a', 'b'].map(id);
    let f = slow(&[49, 50, 50, 50, 50, 50, 100, 81]);
    let mut play = Play::start(&f, &old, "other");
    play.branch(0, &a).ahead(&a, &old);
    play.swap(&a, &old).ancestor(&a, &a, true);
    plays(&f, &play, &[""], answer(Updated, &a, &[Merged])).await;
    assert_eq!(allowed(&f), [120, 120, 120, 120, 101, 51, 120, 81]);
    assert!(!fs::exists(stored(&f)).unwrap());
}
