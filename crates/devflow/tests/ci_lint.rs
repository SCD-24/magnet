//! `devflow ci-lint` against small workflow files tracked in a temp repo.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

const EXIT_OK: i32 = 0;
const EXIT_FINDINGS: i32 = 1;
const EXIT_USAGE: i32 = 2;
const WORKFLOW: &str = ".github/workflows/ci.yml";

const BARE: &str = "name: ci
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: npm ci
      - run: npm run build
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm ci
      - run: npm test
";

const TUNED: &str = "name: ci
on:
  push:
    paths:
      - src/**
concurrency:
  group: ci
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/cache@v4
      - run: npm test
";

const GITLAB: &str = "stages:
  - test
unit:
  script:
    - npm ci
    - npm test
lint:
  script:
    - npm ci
";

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

/// A temp repo with the given tracked files.
fn repo_with(files: &[(&str, &str)]) -> TempDir {
    let repo = TempDir::new().expect("temp repo");
    git(repo.path(), &["init", "-q"]);
    for (name, text) in files {
        let path = repo.path().join(name);
        fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
        fs::write(&path, text).expect("file");
        git(repo.path(), &["add", name]);
    }
    repo
}

fn ci_lint(repo: &Path, args: &[&str]) -> Output {
    let home = TempDir::new().expect("temp home");
    Command::new(env!("CARGO_BIN_EXE_devflow"))
        .arg("ci-lint")
        .args(args)
        .current_dir(repo)
        .env("HOME", home.path())
        .output()
        .expect("devflow runs")
}

fn text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn no_ci_files_exits_0_with_a_message() {
    let repo = repo_with(&[("README.md", "hi\n")]);

    let out = ci_lint(repo.path(), &[]);

    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert!(text(&out).contains("no CI files found"), "{}", text(&out));
}

#[test]
fn bare_workflow_reports_each_rule_at_its_line() {
    let repo = repo_with(&[(WORKFLOW, BARE)]);

    let out = ci_lint(repo.path(), &[]);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(EXIT_FINDINGS), "{stdout}");
    for expected in [
        format!("{WORKFLOW}:3: no-cache: "),
        format!("{WORKFLOW}:3: no-concurrency: "),
        format!("{WORKFLOW}:3: no-path-filter: "),
        format!("{WORKFLOW}:9: no-timeout: "),
        format!("{WORKFLOW}:12: duplicate-command: "),
    ] {
        assert!(stdout.contains(&expected), "missing {expected}\n{stdout}");
    }
    assert_eq!(stdout.matches("duplicate-command").count(), 1, "{stdout}");
}

#[test]
fn tuned_workflow_has_no_findings() {
    let repo = repo_with(&[(WORKFLOW, TUNED)]);

    let out = ci_lint(repo.path(), &[]);

    assert_eq!(out.status.code(), Some(EXIT_OK), "{}", text(&out));
    assert!(text(&out).contains("0 findings"), "{}", text(&out));
}

#[test]
fn gitlab_script_blocks_are_read_for_duplicates_and_timeouts() {
    let repo = repo_with(&[(".gitlab-ci.yml", GITLAB)]);

    let out = ci_lint(repo.path(), &[]);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(EXIT_FINDINGS), "{stdout}");
    assert!(
        stdout.contains(".gitlab-ci.yml:3: no-timeout: "),
        "{stdout}"
    );
    assert!(
        stdout.contains(".gitlab-ci.yml:9: duplicate-command: "),
        "{stdout}"
    );
}

#[test]
fn arguments_are_a_usage_error() {
    let repo = repo_with(&[(WORKFLOW, TUNED)]);

    let out = ci_lint(repo.path(), &["--bogus"]);

    assert_eq!(out.status.code(), Some(EXIT_USAGE));
}
