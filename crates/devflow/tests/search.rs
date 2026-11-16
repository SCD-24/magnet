//! `devflow find`, `tests-for` and `impact` against a small multi-language repo,
//! with and without rg and ctags on PATH.

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use tempfile::TempDir;

const FIRST_LINE: &str = "text match: a miss is not proof of no use";
const NO_RG: &str = "rg is not on PATH";
const NO_CTAGS: &str = "ctags is not on PATH";
const EXIT_FINDINGS: i32 = 1;
const EXIT_USAGE: i32 = 2;
const NAME_LIMIT: usize = 12;
const LINE_CAP: usize = 40;
const NEEDLE_LINES: usize = 50;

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

/// The path of `tool` on the real PATH.
fn locate(tool: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(tool))
        .find(|candidate| candidate.is_file())
}

fn has(tool: &str) -> bool {
    locate(tool).is_some()
}

struct Fixture {
    repo: TempDir,
    home: TempDir,
    bin: TempDir,
}

fn put(repo: &Path, name: &str, text: &str) {
    let path = repo.join(name);
    fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
    fs::write(path, text).expect("write");
}

/// A Python, TypeScript and Go repo with tests, one orphan test and a noisy file.
fn fixture() -> Fixture {
    let repo = TempDir::new().expect("repo");
    git(repo.path(), &["init", "-q"]);
    put(
        repo.path(),
        "src/util.py",
        "def helper_fn():\n    return 1\n",
    );
    put(
        repo.path(),
        "src/app.py",
        "from util import helper_fn\nhelper_fn()\n",
    );
    put(
        repo.path(),
        "src/widget.ts",
        "export function widgetMake() {}\n",
    );
    put(
        repo.path(),
        "src/main.ts",
        "import { widgetMake } from './widget';\n",
    );
    put(
        repo.path(),
        "src/widget.test.ts",
        "test('makes', () => {});\n",
    );
    put(repo.path(), "tests/test_util.py", "import util\n");
    put(
        repo.path(),
        "tests/test_gone.py",
        "def test_x():\n    pass\n",
    );
    put(
        repo.path(),
        "pkg/calc.go",
        "package pkg\nfunc Calc() int { return 1 }\n",
    );
    put(
        repo.path(),
        "pkg/calc_test.go",
        "package pkg\nfunc TestCalc() {}\n",
    );
    put(
        repo.path(),
        "pkg/sub/deep.go",
        "package sub\nfunc Calc() {}\n",
    );
    let noisy = "needle\n".repeat(NEEDLE_LINES);
    put(repo.path(), "noise.txt", &noisy);
    git(repo.path(), &["add", "-A"]);
    Fixture {
        repo,
        home: TempDir::new().expect("home"),
        bin: TempDir::new().expect("bin"),
    }
}

impl Fixture {
    /// Runs devflow; `tools` is the only set of programs on the child's PATH
    /// (git is always there), or the real PATH when `None`.
    fn run(&self, tools: Option<&[&str]>, args: &[&str]) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_devflow"));
        command
            .args(args)
            .current_dir(self.repo.path())
            .env("HOME", self.home.path());
        if let Some(tools) = tools {
            for tool in std::iter::once(&"git").chain(tools) {
                let link = self.bin.path().join(tool);
                if !link.exists() {
                    symlink(locate(tool).expect("tool on PATH"), link).expect("link");
                }
            }
            command.env("PATH", self.bin.path());
        }
        command.output().expect("devflow runs")
    }
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn lines_starting(text: &str, prefix: &str) -> usize {
    text.lines().filter(|line| line.starts_with(prefix)).count()
}

#[test]
fn find_without_rg_and_ctags_walks_tracked_files() {
    let fx = fixture();
    let out = fx.run(Some(&[]), &["find", "helper_fn"]);
    let text = stdout(&out);
    assert_eq!(out.status.code(), Some(0), "{text}");
    assert_eq!(text.lines().next(), Some(FIRST_LINE));
    assert!(text.contains(NO_RG) && text.contains(NO_CTAGS), "{text}");
    assert!(text.contains("helper_fn: 3 matches (0 definitions, 3 references)"));
    assert!(text.contains("ref src/app.py:2: helper_fn()"), "{text}");
}

#[test]
fn find_without_rg_but_with_ctags_gives_definitions() {
    if !has("ctags") {
        return;
    }
    let fx = fixture();
    let text = stdout(&fx.run(Some(&["ctags"]), &["find", "widgetMake"]));
    assert!(text.contains(NO_RG) && !text.contains(NO_CTAGS), "{text}");
    assert!(text.contains("def src/widget.ts:1: [f]"), "{text}");
    assert!(text.contains("ref src/main.ts:1:"), "{text}");
}

#[test]
fn find_with_rg_but_without_ctags_names_only_ctags() {
    if !has("rg") {
        return;
    }
    let fx = fixture();
    let text = stdout(&fx.run(Some(&["rg"]), &["find", "helper_fn"]));
    assert!(text.contains(NO_CTAGS) && !text.contains(NO_RG), "{text}");
    assert!(text.contains("helper_fn: 3 matches"), "{text}");
}

#[test]
fn find_with_everything_on_path() {
    let fx = fixture();
    let text = stdout(&fx.run(None, &["find", "Calc", "widgetMake"]));
    assert_eq!(text.lines().next(), Some(FIRST_LINE));
    assert!(text.contains("Calc: "), "{text}");
    assert!(text.contains("pkg/calc.go:2"), "{text}");
    if has("ctags") {
        assert!(text.contains("def src/widget.ts:1: [f]"), "{text}");
    }
}

#[test]
fn find_scope_limits_the_search() {
    let fx = fixture();
    let text = stdout(&fx.run(Some(&[]), &["find", "Calc", "--scope", "pkg/sub"]));
    assert!(text.contains("Calc: 1 matches"), "{text}");
    assert!(!text.contains("pkg/calc.go"), "{text}");
}

#[test]
fn find_caps_lines_per_name_and_counts_the_rest() {
    let fx = fixture();
    let text = stdout(&fx.run(Some(&[]), &["find", "needle"]));
    assert!(
        text.contains(&format!("needle: {NEEDLE_LINES} matches")),
        "{text}"
    );
    assert_eq!(lines_starting(&text, "ref noise.txt"), LINE_CAP);
    let left = NEEDLE_LINES - LINE_CAP;
    assert!(text.contains(&format!("needle: {left} more matches not shown")));
}

#[test]
fn find_takes_at_most_twelve_names_and_a_real_scope() {
    let fx = fixture();
    let names: Vec<String> = (0..=NAME_LIMIT).map(|n| format!("n{n}")).collect();
    let mut args = vec!["find"];
    args.extend(names.iter().map(String::as_str));
    assert_eq!(fx.run(None, &args).status.code(), Some(EXIT_USAGE));
    let missing = fx.run(None, &["find", "x", "--scope", "nope"]);
    assert_eq!(missing.status.code(), Some(EXIT_USAGE));
    assert_eq!(fx.run(None, &["find"]).status.code(), Some(EXIT_USAGE));
}

#[test]
fn tests_for_matches_by_name_and_by_mention() {
    let fx = fixture();
    let text = stdout(&fx.run(None, &["tests-for", "src/util.py", "src/widget.ts"]));
    assert!(
        text.contains("src/util.py: tests/test_util.py (name)"),
        "{text}"
    );
    assert!(
        text.contains("src/widget.ts: src/widget.test.ts (name)"),
        "{text}"
    );
    let go = stdout(&fx.run(None, &["tests-for", "pkg/calc.go"]));
    assert!(go.contains("pkg/calc.go: pkg/calc_test.go (name)"), "{go}");
    let none = stdout(&fx.run(None, &["tests-for", "src/app.py"]));
    assert!(none.contains("src/app.py: no test files found"), "{none}");
}

#[test]
fn tests_for_finds_a_test_that_only_mentions_the_module() {
    let fx = fixture();
    put(fx.repo.path(), "spec/flow.rb", "require 'src/main'\n");
    git(fx.repo.path(), &["add", "-A"]);
    let text = stdout(&fx.run(None, &["tests-for", "src/main.ts"]));
    assert!(
        text.contains("src/main.ts: spec/flow.rb (mention)"),
        "{text}"
    );
}

#[test]
fn tests_for_orphans_lists_tests_without_a_subject() {
    let fx = fixture();
    let out = fx.run(None, &["tests-for", "--orphans"]);
    let text = stdout(&out);
    assert_eq!(out.status.code(), Some(EXIT_FINDINGS), "{text}");
    assert!(
        text.contains("tests/test_gone.py: no module named gone"),
        "{text}"
    );
    assert!(!text.contains("test_util"), "{text}");
    let mixed = fx.run(None, &["tests-for", "--orphans", "src/util.py"]);
    assert_eq!(mixed.status.code(), Some(EXIT_USAGE));
}

#[test]
fn impact_lists_files_that_reference_the_module() {
    let fx = fixture();
    let text = stdout(&fx.run(Some(&[]), &["impact", "src/widget.ts"]));
    assert_eq!(text.lines().next(), Some(FIRST_LINE));
    assert!(
        text.contains("src/widget.ts: 1 files reference it"),
        "{text}"
    );
    assert!(text.contains("  src/main.ts:1"), "{text}");
    assert!(!text.contains("  src/widget.ts:"), "{text}");
}

#[test]
fn unknown_options_and_missing_files_are_usage_errors() {
    let fx = fixture();
    assert_eq!(fx.run(None, &["impact"]).status.code(), Some(EXIT_USAGE));
    assert_eq!(fx.run(None, &["tests-for"]).status.code(), Some(EXIT_USAGE));
    let bad = fx.run(None, &["impact", "--scope", "src", "a.py"]);
    assert_eq!(bad.status.code(), Some(EXIT_USAGE));
}
