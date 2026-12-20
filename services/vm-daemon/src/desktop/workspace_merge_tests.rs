use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use super::super::end::STATUS;
use super::super::tests::{git, probe, Fixture, ID, NO_FILTERS};
use super::super::{WorkspaceError, Ws};
use super::branch::Step;
use super::parse::{checkout_of, target_ok};
use super::{BranchOutcome, MergedWorkspaces, TargetOutcome, TARGET_STATUS};
use crate::desktop::session_tests::AGENT;
use BranchOutcome::Missing;
use TargetOutcome::Unchanged;

pub(super) const SUBS: [&str; 3] = [
    "01BX5ZZKBKACTAV9WEVGEMMVRZ",
    "01BX5ZZKBKACTAV9WEVGEMMVS0",
    "01BX5ZZKBKACTAV9WEVGEMMVS1",
];
const PROBED: &str = "core.repositoryformatversion\n0\0\n";
pub(super) const NOTE: &str =
    "3 items left out; full output: /home/u/.devflow/repo-0123abcd/logs/git.txt\n";
pub(super) const REFUSED: WorkspaceError = WorkspaceError::Refused;

pub(super) type Said = Ws<MergedWorkspaces>;

pub(super) fn id(c: char) -> String {
    c.to_string().repeat(40)
}

pub(super) fn line(id: &str) -> String {
    format!("{id}\n")
}

pub(super) fn branch_ref(n: usize) -> String {
    format!("refs/heads/sub/{}", SUBS[n].to_ascii_lowercase())
}

pub(super) fn at(path: &str, branch: &str) -> String {
    let head = id('9');
    format!("worktree {path}\0HEAD {head}\0branch refs/heads/{branch}\0\0\n")
}

#[allow(clippy::unnecessary_wraps)]
pub(super) fn answer(target: TargetOutcome, head: &str, outcomes: &[BranchOutcome]) -> Said {
    let result = |(sub, outcome): (&&str, &BranchOutcome)| Step::plain(sub, *outcome).result;
    Ok(MergedWorkspaces {
        target,
        head_sha: head.to_string(),
        results: SUBS.iter().zip(outcomes).map(result).collect(),
    })
}

pub(super) struct Play {
    repo: String,
    home: String,
    pub(super) steps: Vec<(String, i32, String)>,
}

impl Play {
    pub(super) fn new(f: &Fixture) -> Self {
        let (repo, home, steps) = (f.repo(), f.home.clone(), Vec::new());
        Self { repo, home, steps }
    }

    pub(super) fn listing(f: &Fixture, old: &str, list: &str) -> Self {
        let mut play = Self::new(f);
        let target = "rev-parse --verify refs/heads/main^{commit}";
        play.probed(&f.repo()).git(target, 0, &line(old));
        play.git("worktree list --porcelain -z", 0, list);
        play
    }

    pub(super) fn start(f: &Fixture, old: &str, on: &str) -> Self {
        let (mut play, repo) = (Self::listing(f, old, &at(&f.repo(), on)), f.repo());
        if on == "main" {
            play.guarded(&repo, &repo, &TARGET_STATUS.join(" "));
        }
        play
    }

    pub(super) fn exit(&mut self, line: &str, status: i32, stdout: &str) -> &mut Self {
        let step = (line.to_string(), status, stdout.to_string());
        self.steps.push(step);
        self
    }

    pub(super) fn git(&mut self, args: &str, status: i32, stdout: &str) -> &mut Self {
        let line = git(&self.repo, args);
        self.exit(&line, status, stdout)
    }

    pub(super) fn probed(&mut self, folder: &str) -> &mut Self {
        self.exit(&probe(folder), 0, PROBED)
    }

    pub(super) fn guarded(&mut self, config_of: &str, run_in: &str, args: &str) -> &mut Self {
        let line = git(run_in, &format!("{NO_FILTERS} {args}"));
        self.probed(config_of).exit(&line, 0, "")
    }

    pub(super) fn answering(&mut self, status: i32, stdout: &str) -> &mut Self {
        let last = self.steps.last_mut().unwrap();
        (last.1, last.2) = (status, stdout.to_string());
        self
    }

    pub(super) fn dir(&self, n: usize) -> String {
        format!("{}/.sub-agents/{}", self.home, SUBS[n].to_ascii_lowercase())
    }

    pub(super) fn branch(&mut self, n: usize, sha: &str) -> &mut Self {
        let asked = format!("rev-parse --verify {}^{{commit}}", branch_ref(n));
        self.git(&asked, 0, &line(sha))
    }

    pub(super) fn gone(&mut self, n: usize) -> &mut Self {
        self.branch(n, "").answering(1, "")
    }

    pub(super) fn committed(&mut self, n: usize) -> &mut Self {
        let dir = self.dir(n);
        let head = git(&dir, "symbolic-ref HEAD");
        self.exit(&head, 0, &line(&branch_ref(n)));
        self.guarded(&dir, &dir, &STATUS.join(" "))
    }

    pub(super) fn ancestor(&mut self, old: &str, new: &str, is: bool) -> &mut Self {
        let args = format!("merge-base --is-ancestor {old} {new}");
        self.git(&args, i32::from(!is), "")
    }

    pub(super) fn ahead(&mut self, sha: &str, cur: &str) -> &mut Self {
        self.ancestor(sha, cur, false).ancestor(cur, sha, true)
    }

    pub(super) fn merge_tree(&mut self, cur: &str, sha: &str, stdout: &str) -> &mut Self {
        let repo = self.repo.clone();
        let merge = format!("merge-tree --write-tree --name-only --no-messages {cur} {sha}");
        self.ancestor(sha, cur, false).ancestor(cur, sha, false);
        self.guarded(&repo, &repo, &merge).answering(0, stdout)
    }

    pub(super) fn commit_tree(&mut self, n: usize, ids: [&str; 4]) -> &mut Self {
        let ([t, c, s, made], branch) = (ids, branch_ref(n).replace("refs/heads/", ""));
        let args = format!("commit-tree {t} -p {c} -p {s} -m Merge branch '{branch}' into main");
        self.git(&args, 0, &line(made))
    }

    pub(super) fn swap(&mut self, new: &str, old: &str) -> &mut Self {
        let args = format!("update-ref refs/heads/main {new} {old}");
        self.git(&args, 0, "")
    }

    pub(super) fn forward(&mut self, new: &str) -> &mut Self {
        let (repo, args) = (self.repo.clone(), format!("merge --ff-only {new}"));
        self.guarded(&repo, &repo, &args)
    }

    pub(super) fn removed(&mut self, n: usize, folder: bool, sha: &str, new: &str) -> &mut Self {
        let (repo, dir) = (self.repo.clone(), self.dir(n));
        self.ancestor(sha, new, true);
        if folder {
            self.guarded(&dir, &repo, &format!("worktree remove {dir}"));
        }
        let args = format!("update-ref --no-deref -d {} {sha}", branch_ref(n));
        self.git(&args, 0, "")
    }

    pub(super) fn lines(&self) -> Vec<String> {
        self.steps.iter().map(|step| step.0.clone()).collect()
    }

    fn script(&self, f: &Fixture) {
        for (n, (_, status, stdout)) in (1..).zip(&self.steps) {
            f.reply(n, *status, stdout);
        }
    }
}

pub(super) async fn ask(f: &Fixture, call: [&str; 4], branches: &[(&str, &str)]) -> Said {
    let pair = |pair: &(&str, &str)| (pair.0.to_string(), pair.1.to_string());
    let branches: Vec<(String, String)> = branches.iter().map(pair).collect();
    let merged = (f.m).merge_workspaces(call[0], call[1], call[2], &branches, call[3]);
    merged.await
}

pub(super) async fn plays(f: &Fixture, play: &Play, heads: &[&str], said: Said) {
    play.script(f);
    let branches: Vec<(&str, &str)> = SUBS.into_iter().zip(heads.iter().copied()).collect();
    let answered = ask(f, [AGENT, "~/repo", "main", "req-1"], &branches).await;
    assert_eq!(f.ran(), play.lines());
    assert_eq!(answered, said);
}

pub(super) fn stored(f: &Fixture) -> PathBuf {
    PathBuf::from(format!("{}/../.run/merges/{ID}", f.home))
}

fn is_invalid(said: &Said) -> bool {
    matches!(said, Err(WorkspaceError::Invalid(_)))
}

#[tokio::test(start_paused = true)]
async fn a_malformed_request_is_refused_before_anything_runs() {
    let f = Fixture::new();
    let (long, upper) = ("t".repeat(201), id('a').to_uppercase());
    let (ok, one) = ([AGENT, "~/repo", "main", "r"], [(SUBS[0], "")]);
    let rows = [
        (0, "|nope"),
        (1, "|repo|~/a/|~/a//b|~/missing"),
        (
            2,
            "|-x|a b|a\tb|a\u{1}b|a..b|a~b|a^b|a:b|a?b|a*b|a[b|a\\b|a/|a.lock|sub/x",
        ),
        (3, "|a/b|a.b"),
    ];
    for (field, values) in rows {
        for value in values.split('|').chain([long.as_str()]) {
            let mut call = ok;
            call[field] = value;
            let said = ask(&f, call, &one).await;
            assert!(is_invalid(&said), "{field} {value:?}");
        }
    }
    for target in ["main", "feature/x.y", "a.lock.b", "subs/x", &long[..200]] {
        assert!(target_ok(target), "{target:?}");
    }
    let heads = ["abc", "HEAD", &upper, &long[..41]].map(|head| vec![(SUBS[0], head)]);
    let (many, twice) = (vec![one[0]; 17], vec![one[0], (SUBS[1], ""), one[0]]);
    for branches in heads
        .into_iter()
        .chain([vec![], many, vec![("nope", "")], twice])
    {
        let said = ask(&f, ok, &branches).await;
        assert!(is_invalid(&said), "{branches:?}");
    }
    assert_eq!(f.host.lines(), [""; 0]);
}

#[tokio::test(start_paused = true)]
async fn a_known_request_id_answers_from_the_daemon_s_own_folder_without_a_command() {
    let f = Fixture::new();
    let old = id('a');
    let mut play = Play::start(&f, &old, "other");
    play.gone(0);
    plays(&f, &play, &[""], answer(Unchanged, &old, &[Missing])).await;
    plays(&f, &play, &[""], answer(Unchanged, &old, &[Missing])).await;
    for (target, n, head) in [("main", 1, ""), ("main", 0, &*old), ("dev", 0, "")] {
        let call = [AGENT, "~/repo", target, "req-1"];
        let said = ask(&f, call, &[(SUBS[n], head)]).await;
        assert!(is_invalid(&said), "{target} {n} {head}");
    }
    assert_eq!(f.ran().len(), 4);
    let merges = stored(&f);
    let mode = |path: &PathBuf| fs::metadata(path).unwrap().permissions().mode() & 0o7777;
    assert_eq!((mode(&merges), mode(&merges.join("req-1"))), (0o700, 0o600));
    assert_eq!(fs::read_dir(&merges).unwrap().count(), 1);
    assert!(!fs::exists(format!("{}/.sub-agents", f.home)).unwrap());
}

#[tokio::test(start_paused = true)]
async fn the_65th_stored_answer_removes_the_oldest() {
    let f = Fixture::new();
    let (merges, old) = (stored(&f), id('a'));
    fs::create_dir_all(&merges).unwrap();
    let hour_ago = SystemTime::now() - Duration::from_secs(3600);
    for n in 10..74 {
        let file = fs::File::create(merges.join(format!("old-{n}"))).unwrap();
        let age = hour_ago - Duration::from_secs(n);
        file.set_modified(age).unwrap();
    }
    let mut play = Play::start(&f, &old, "other");
    play.gone(0);
    plays(&f, &play, &[""], answer(Unchanged, &old, &[Missing])).await;
    let kept = |name: &str| fs::exists(merges.join(name)).unwrap();
    assert_eq!(fs::read_dir(&merges).unwrap().count(), 64);
    assert!(kept("req-1") && kept("old-72") && !kept("old-73"));
}

#[tokio::test(start_paused = true)]
async fn a_target_that_is_no_branch_is_its_own_error_and_two_calls_do_not_interleave() {
    let f = Fixture::new();
    let mut play = Play::new(&f);
    for target in ["main", "dev"] {
        let asked = format!("rev-parse --verify refs/heads/{target}^{{commit}}");
        play.probed(&f.repo()).git(&asked, 1, "");
    }
    play.script(&f);
    let one = [(SUBS[0], "")];
    let first = ask(&f, [AGENT, "~/repo", "main", "r1"], &one);
    let second = ask(&f, [AGENT, "~/repo", "dev", "r2"], &one);
    let missing: Said = Err(WorkspaceError::TargetMissing);
    assert_eq!(tokio::join!(first, second), (missing.clone(), missing));
    assert_eq!(f.ran(), play.lines());
}

#[test]
fn the_worktree_list_names_the_one_folder_of_the_target_branch() {
    let main = "refs/heads/main";
    let all = [
        "worktree /h/bare\0bare\0\0worktree /h/a\0HEAD 1\0detached\0\0",
        "worktree /h/b\0HEAD 2\0branch refs/heads/main\0locked a\nreason\0\0",
        "worktree /h/c\0HEAD 3\0branch refs/heads/main2\0prunable gone\0\0\n",
    ];
    let all = all.concat();
    let read = |said: &str, branch| checkout_of(said.as_bytes(), false, branch);
    assert_eq!(read(&all, main), Ok(Some("/h/b".to_string())));
    assert_eq!(read(all.trim_end(), main), Ok(Some("/h/b".to_string())));
    assert_eq!(read(&all, "refs/heads/mai"), Ok(None));
    assert_eq!(read("", main), Ok(None));
    let twice = at("/h/a", "main").replace('\n', "") + &at("/h/b", "main");
    let cut = format!("worktree /h/b\0HEAD 2\0{NOTE}");
    let not_ended = "worktree /h/b\0HEAD 2\0branch refs/heads/main\0\n";
    let no_folder = ["HEAD 2\0branch refs/heads/main\0\0\n", "worktree \0\0\n"];
    let short = [NOTE, not_ended, "worktree /h/b\0\0\n\n", &twice, &cut];
    for said in short.into_iter().chain(no_folder) {
        assert_eq!(read(said, main), Err(REFUSED), "{said:?}");
    }
    assert_eq!(checkout_of(all.as_bytes(), true, main), Err(REFUSED));
    let not_utf8 = b"worktree /h/\xff\0\0\n";
    assert_eq!(checkout_of(not_utf8, false, main), Err(REFUSED));
}

#[tokio::test(start_paused = true)]
async fn only_the_target_s_own_folder_is_used_and_only_after_its_check() {
    let old = id('a');
    let outside = |f: &Fixture| {
        symlink(f.repo(), format!("{}/link", f.home)).unwrap();
        ["/etc", "~/link", "~/repo/", "~/no"].map(|path| path.replace('~', &f.home))
    };
    let f = Fixture::new();
    let list: String = outside(&f).iter().map(|path| at(path, "main2")).collect();
    let mut play = Play::listing(&f, &old, &(list.replace('\n', "") + "\n"));
    play.gone(0);
    plays(&f, &play, &[""], answer(Unchanged, &old, &[Missing])).await;
    for n in 0..4 {
        let f = Fixture::new();
        let play = Play::listing(&f, &old, &at(&outside(&f)[n], "main"));
        plays(&f, &play, &[""], Err(REFUSED)).await;
    }
}
