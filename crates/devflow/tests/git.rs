//! The hardened git wrapper, `devflow git` refusals, missing git and the output budget.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

const BUDGET_CHARS: usize = 10_000;
const BIG_FILE_LINES: usize = 3_000;
const EXECUTABLE: u32 = 0o755;

/// Plain git for test setup, with the user's own config kept out.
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

fn devflow(dir: &Path, home: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_devflow"))
        .args(args)
        .current_dir(dir)
        .env("HOME", home)
        .output()
        .expect("devflow runs")
}

/// A repo with an identity and one commit, plus a separate HOME.
fn repo() -> (TempDir, TempDir) {
    let repo = TempDir::new().expect("temp repo");
    let home = TempDir::new().expect("temp home");
    git(repo.path(), &["init", "-q"]);
    git(repo.path(), &["config", "user.name", "Test"]);
    git(
        repo.path(),
        &["config", "user.email", "test@example.invalid"],
    );
    git(
        repo.path(),
        &["commit", "-q", "--allow-empty", "-m", "first"],
    );
    (repo, home)
}

fn write_script(path: &Path, marker: &Path) {
    fs::write(path, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).expect("script");
    fs::set_permissions(path, fs::Permissions::from_mode(EXECUTABLE)).expect("chmod");
}

/// Sets a hooks path and an fsmonitor in .git/config whose scripts leave markers. Signing is
/// armed apart ([`arm_hostile_signing`]): a plain git commit fails once it is on.
fn arm_hostile_config(repo: &Path, marks: &Path) {
    let hooks = marks.join("hooks");
    fs::create_dir(&hooks).expect("hooks dir");
    write_script(&hooks.join("pre-commit"), &marks.join("hook-ran"));
    write_script(&marks.join("fsmonitor.sh"), &marks.join("fsmonitor-ran"));
    git(
        repo,
        &["config", "core.hooksPath", &hooks.display().to_string()],
    );
    let fsmonitor = marks.join("fsmonitor.sh").display().to_string();
    git(repo, &["config", "core.fsmonitor", &fsmonitor]);
}

/// Turns commit signing on in .git/config, with a signing program that leaves a marker.
fn arm_hostile_signing(repo: &Path, marks: &Path) {
    write_script(&marks.join("gpg.sh"), &marks.join("gpg-ran"));
    let program = marks.join("gpg.sh").display().to_string();
    git(repo, &["config", "gpg.program", &program]);
    git(repo, &["config", "commit.gpgSign", "true"]);
}

/// A plain git commit that may fail: the signing program signs nothing.
fn plain_commit_attempt(repo: &Path) {
    Command::new("git")
        .args(["commit", "-q", "--allow-empty", "-m", "signed"])
        .current_dir(repo)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("git runs");
}

#[test]
fn wrapper_ignores_hostile_repo_config() {
    let (repo, home) = repo();
    let marks = TempDir::new().expect("marks");
    arm_hostile_config(repo.path(), marks.path());
    git(repo.path(), &["status"]);
    git(
        repo.path(),
        &["commit", "-q", "--allow-empty", "-m", "plain"],
    );
    // Signing is armed only now: with it, the plain commit above would fail.
    arm_hostile_signing(repo.path(), marks.path());
    plain_commit_attempt(repo.path());
    assert!(
        marks.path().join("gpg-ran").exists(),
        "plain git runs the signing program"
    );
    fs::remove_file(marks.path().join("gpg-ran")).expect("reset");
    assert!(
        marks.path().join("hook-ran").exists(),
        "plain git runs the hook"
    );
    assert!(
        marks.path().join("fsmonitor-ran").exists(),
        "plain git runs fsmonitor"
    );
    fs::remove_file(marks.path().join("hook-ran")).expect("reset");
    fs::remove_file(marks.path().join("fsmonitor-ran")).expect("reset");

    let status = devflow(repo.path(), home.path(), &["git", "--", "status"]);
    let commit = devflow(
        repo.path(),
        home.path(),
        &["git", "--", "commit", "--allow-empty", "-m", "x"],
    );

    assert_eq!(status.status.code(), Some(0), "{status:?}");
    assert_eq!(commit.status.code(), Some(0), "{commit:?}");
    assert!(
        !marks.path().join("hook-ran").exists(),
        "hook ran through devflow"
    );
    assert!(
        !marks.path().join("fsmonitor-ran").exists(),
        "fsmonitor ran through devflow"
    );
    assert!(
        !marks.path().join("gpg-ran").exists(),
        "the signing program ran through devflow"
    );
}

#[test]
fn git_status_works() {
    let (repo, home) = repo();
    fs::write(repo.path().join("new.txt"), "x").expect("file");

    let out = devflow(
        repo.path(),
        home.path(),
        &["git", "--", "status", "--short"],
    );

    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout), "?? new.txt\n");
}

#[test]
fn refused_subcommands_exit_2() {
    let (repo, home) = repo();
    for sub in ["clone", "fetch", "pull", "push", "remote", "submodule"] {
        let out = devflow(repo.path(), home.path(), &["git", "--", "-c", "a.b=c", sub]);
        assert_eq!(out.status.code(), Some(2), "{sub}: {out:?}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("use plain git for network operations"),
            "{sub}: {stderr}"
        );
    }
}

#[test]
fn missing_git_exits_3() {
    let (repo, home) = repo();
    let empty_path = TempDir::new().expect("empty PATH dir");

    let out = Command::new(env!("CARGO_BIN_EXE_devflow"))
        .args(["git", "--", "status"])
        .current_dir(repo.path())
        .env("HOME", home.path())
        .env("PATH", empty_path.path())
        .output()
        .expect("devflow runs");

    assert_eq!(out.status.code(), Some(3), "{out:?}");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("git is not available on this computer"),
        "{stderr}"
    );
}

/// A repo whose `big.txt` has more lines than the budget can print.
fn big_repo() -> (TempDir, TempDir) {
    let (repo, home) = repo();
    let lines: Vec<String> = (0..BIG_FILE_LINES)
        .map(|n| format!("line {n:05} padding"))
        .collect();
    fs::write(repo.path().join("big.txt"), lines.join("\n") + "\n").expect("big file");
    git(repo.path(), &["add", "big.txt"]);
    git(repo.path(), &["commit", "-q", "-m", "big"]);
    (repo, home)
}

fn spilled_log(home: &Path) -> std::path::PathBuf {
    let state = fs::read_dir(home.join(".devflow"))
        .expect("state dir")
        .next()
        .expect("one repo");
    state.expect("entry").path().join("logs").join("git.txt")
}

#[test]
fn output_budget_cuts_and_spills() {
    let (repo, home) = big_repo();

    let out = devflow(
        repo.path(),
        home.path(),
        &["git", "--", "show", "HEAD:big.txt"],
    );

    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.chars().count() <= BUDGET_CHARS,
        "{} chars",
        stdout.chars().count()
    );
    let last = stdout.lines().last().expect("footer");
    let log = spilled_log(home.path());
    let shown = stdout.lines().count() - 1;
    assert_eq!(
        last,
        format!(
            "{} items left out; full output: {}",
            BIG_FILE_LINES - shown,
            log.display()
        )
    );
    assert_eq!(
        fs::read_to_string(&log).expect("log").lines().count(),
        BIG_FILE_LINES
    );
    let dir_name = log
        .parent()
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .expect("key");
    let repo_name = repo
        .path()
        .canonicalize()
        .expect("root")
        .file_name()
        .expect("name")
        .to_owned();
    let key = dir_name.to_string_lossy();
    let (name, hash) = key.rsplit_once('-').expect("name-hash");
    assert_eq!(name, repo_name.to_string_lossy());
    assert!(
        hash.len() == 8 && hash.chars().all(|c| c.is_ascii_hexdigit()),
        "{key}"
    );
}

#[test]
fn limit_and_offset_page_the_items() {
    let (repo, home) = big_repo();
    let args = [
        "git",
        "--limit",
        "2",
        "--offset",
        "10",
        "--",
        "show",
        "HEAD:big.txt",
    ];

    let out = devflow(repo.path(), home.path(), &args);

    let stdout = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(&lines[..2], ["line 00010 padding", "line 00011 padding"]);
    let left_out = BIG_FILE_LINES - 10 - 2;
    assert!(
        lines[2].starts_with(&format!("{left_out} items left out; full output: ")),
        "{stdout}"
    );
}

#[test]
fn json_output_stays_in_budget() {
    let (repo, home) = big_repo();

    let out = devflow(
        repo.path(),
        home.path(),
        &["git", "--json", "--", "show", "HEAD:big.txt"],
    );

    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.chars().count() <= BUDGET_CHARS,
        "{} chars",
        stdout.chars().count()
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("json");
    let shown = value["items"].as_array().expect("items").len();
    assert_eq!(value["total"], BIG_FILE_LINES);
    assert_eq!(value["omitted"], BIG_FILE_LINES - shown);
    assert_eq!(value["data"]["status"], 0);
}
