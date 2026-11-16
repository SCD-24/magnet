//! One pass through every devflow command on a temp repo with HOME redirected:
//! exit codes, the stdout budget, and that nothing is written outside the temp
//! HOME and the temp repo. Secret-looking text is assembled at run time.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

const BUDGET: usize = 10_000;
const OK: i32 = 0;
const FINDINGS: i32 = 1;
const USAGE: i32 = 2;

struct Flow {
    _outer: TempDir,
    outer: PathBuf,
    home: PathBuf,
    repo: PathBuf,
}

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .expect("git runs");
    assert!(status.success(), "git {args:?} failed");
}

fn put(repo: &Path, name: &str, text: &str) {
    let path = repo.join(name);
    fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
    fs::write(path, text).expect("write");
}

fn commit(repo: &Path, message: &str) {
    git(repo, &["add", "-A"]);
    git(repo, &["commit", "-q", "-m", message]);
}

fn first_files(repo: &Path) {
    put(repo, "src/util.py", "def helper_fn():\n    return 1\n");
    put(
        repo,
        "src/app.py",
        "from util import helper_fn\nhelper_fn()\n",
    );
    put(repo, "src/widget.ts", "export function widgetMake() {}\n");
    put(
        repo,
        "tests/test_util.py",
        "from util import helper_fn\n\ndef test_helper():\n    assert helper_fn() == 1\n",
    );
    put(
        repo,
        "tests/orphan.py",
        "def test_orphan():\n    assert True\n",
    );
    put(repo, ".github/workflows/ci.yml", "name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make test\n");
}

fn second_files(repo: &Path) {
    let key = ["AKIA", "ABCDEFGHIJKLMNOP"].concat();
    put(repo, "src/config.py", &format!("KEY = \"{key}\"\n"));
    let big = "line of the big file, repeated to pass the output budget\n".repeat(1500);
    put(repo, "big.txt", &big);
}

/// A repo with two commits: a small Python and TypeScript project with tests and a
/// workflow, then a file holding a run-time assembled key and a large text file.
fn fixture() -> Flow {
    let outer = TempDir::new().expect("outer");
    let base = outer.path().canonicalize().expect("canonical");
    let (home, repo) = (base.join("home"), base.join("repo"));
    fs::create_dir_all(&home).expect("home");
    fs::create_dir_all(&repo).expect("repo");
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.invalid"]);
    first_files(&repo);
    commit(&repo, "first");
    second_files(&repo);
    commit(&repo, "second");
    fs::write(base.join("paths.txt"), "src/util.py\n").expect("paths file");
    Flow {
        outer: base,
        home,
        repo,
        _outer: outer,
    }
}

/// Every path under `dir` except git's own folder, with file sizes.
fn listing(dir: &Path) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let mut todo = vec![dir.to_path_buf()];
    while let Some(next) = todo.pop() {
        for entry in fs::read_dir(&next).expect("read dir").flatten() {
            let path = entry.path();
            if path.file_name().is_some_and(|name| name == ".git") {
                continue;
            }
            let size = if path.is_dir() {
                0
            } else {
                fs::metadata(&path).expect("meta").len()
            };
            found.insert(format!("{} {size}", path.display()));
            if path.is_dir() {
                todo.push(path);
            }
        }
    }
    found
}

impl Flow {
    /// Runs the real binary; returns its exit code and stdout, checking the budget.
    fn run(&self, args: &[&str]) -> (i32, String) {
        let out = Command::new(env!("CARGO_BIN_EXE_devflow"))
            .args(args)
            .current_dir(&self.repo)
            .env("HOME", &self.home)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .expect("devflow runs");
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        assert!(
            text.chars().count() <= BUDGET,
            "{args:?} printed over budget"
        );
        (out.status.code().expect("exit code"), text)
    }

    fn expect(&self, args: &[&str], code: i32, needle: &str) -> String {
        let (got, text) = self.run(args);
        assert_eq!(got, code, "{args:?} exit code; stdout:\n{text}");
        assert!(
            text.contains(needle),
            "{args:?} lacks {needle:?}; stdout:\n{text}"
        );
        text
    }
}

fn analysis_steps(flow: &Flow) {
    let paths = flow.outer.join("paths.txt");
    let paths = paths.to_str().expect("utf8");
    flow.expect(&["map"], OK, "");
    flow.expect(&["map", "--check", paths], OK, "map is current");
    flow.expect(&["find", "helper_fn"], OK, "src/util.py");
    flow.expect(&["tests-for", "src/util.py"], OK, "tests/test_util.py");
    flow.expect(&["impact", "src/util.py"], OK, "src/app.py");
    flow.expect(&["outline", "src/util.py"], OK, "helper_fn");
    flow.expect(&["symbol", "widgetMake"], OK, "src/widget.ts");
}

fn repo_steps(flow: &Flow) {
    flow.expect(&["git", "--", "status", "--short"], OK, "");
    let logs = flow.home.join(".devflow");
    let big = flow.expect(&["git", "--", "show", "HEAD:big.txt"], OK, "full output");
    assert!(big.contains("items left out"), "spill note missing:\n{big}");
    assert!(
        listing(&logs)
            .iter()
            .any(|line| line.contains("logs/git.txt")),
        "no spilled log"
    );
    flow.expect(&["worktrees"], OK, "main worktree");
    let found = flow.expect(&["secrets", "HEAD~1..HEAD"], FINDINGS, "src/config.py");
    assert!(!found.contains("ABCDEFGHIJKLMNOP"), "secret value printed");
}

fn rule_steps(flow: &Flow) {
    let rules = r#"{"maxFileLines": 1}"#;
    flow.expect(
        &["standards", "check", "src/app.py", "--rules", rules],
        FINDINGS,
        "file 2 (max 1)",
    );
    flow.expect(
        &[
            "standards",
            "check",
            "src/util.py",
            "--rules",
            r#"{"maxFileLines": 50}"#,
        ],
        OK,
        "0 finding",
    );
    flow.run(&["ci-lint"]);
    flow.run(&["test-dups"]);
    flow.expect(&["nonsense"], USAGE, "");
}

#[test]
fn every_command_runs_and_writes_only_to_temp_home_and_repo() {
    let flow = fixture();
    let before = listing(&flow.repo);
    let outer_before = listing(&flow.outer);
    let (code, _) = flow.run(&["doctor"]);
    assert!(code == OK || code == FINDINGS, "doctor exit {code}");
    analysis_steps(&flow);
    repo_steps(&flow);
    rule_steps(&flow);
    let allowed = flow.home.join(".devflow").display().to_string();
    let stray: Vec<_> = listing(&flow.outer)
        .difference(&outer_before)
        .filter(|line| !line.starts_with(&allowed))
        .cloned()
        .collect();
    assert!(stray.is_empty(), "written outside temp HOME: {stray:?}");
    assert_eq!(listing(&flow.repo), before, "the repo working tree changed");
}
