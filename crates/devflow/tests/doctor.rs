//! `devflow doctor`: identity, toolchains, hosts, repo state and the single ask block.

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use tempfile::TempDir;

const ASK_TITLE: &str = "Ask the user for:";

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

/// A repo with no identity configured, plus a separate HOME.
fn bare_repo() -> (TempDir, TempDir) {
    let repo = TempDir::new().expect("temp repo");
    let home = TempDir::new().expect("temp home");
    git(repo.path(), &["init", "-q"]);
    (repo, home)
}

fn with_identity(repo: &Path) {
    git(repo, &["config", "user.name", "Test"]);
    git(repo, &["config", "user.email", "test@example.invalid"]);
}

fn track(repo: &Path, name: &str, text: &str) {
    fs::write(repo.join(name), text).expect("file");
    git(repo, &["add", name]);
}

/// A folder whose only command is git, so the toolchains of the repo are missing.
fn git_only_path() -> TempDir {
    let path = std::env::var_os("PATH").expect("PATH");
    let real: PathBuf = std::env::split_paths(&path)
        .map(|dir| dir.join("git"))
        .find(|candidate| candidate.is_file())
        .expect("git on PATH");
    let bin = TempDir::new().expect("bin dir");
    symlink(real, bin.path().join("git")).expect("link git");
    bin
}

fn doctor(repo: &Path, home: &Path, path: Option<&Path>) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_devflow"));
    cmd.arg("doctor").current_dir(repo).env("HOME", home);
    if let Some(path) = path {
        cmd.env("PATH", path);
    }
    cmd.output().expect("devflow runs")
}

fn text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn clean_repo_exits_0_and_asks_for_nothing() {
    let (repo, home) = bare_repo();
    with_identity(repo.path());

    let out = doctor(repo.path(), home.path(), None);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(0), "{stdout}");
    assert!(stdout.contains("git identity: ok"), "{stdout}");
    assert!(stdout.contains("resources: MemTotal"), "{stdout}");
    assert!(stdout.contains("  clean"), "{stdout}");
    assert!(
        stdout.ends_with(&format!("{ASK_TITLE}\n  nothing\n")),
        "{stdout}"
    );
}

#[test]
fn missing_identity_is_a_finding() {
    let (repo, home) = bare_repo();

    let out = doctor(repo.path(), home.path(), None);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(1), "{stdout}");
    assert!(
        stdout.contains("git identity: missing user.name, user.email"),
        "{stdout}"
    );
    assert!(
        stdout.contains("  - git identity: user.name, user.email"),
        "{stdout}"
    );
}

#[test]
fn identity_from_the_users_gitconfig_counts() {
    let (repo, home) = bare_repo();
    fs::write(
        home.path().join(".gitconfig"),
        "[user]\n\tname = Test\n\temail = test@example.invalid\n",
    )
    .expect("gitconfig");

    let out = doctor(repo.path(), home.path(), None);

    assert!(text(&out).contains("git identity: ok"), "{}", text(&out));
}

#[test]
fn missing_toolchain_is_a_finding_without_running_anything() {
    let (repo, home) = bare_repo();
    with_identity(repo.path());
    track(repo.path(), "package.json", "{}\n");
    let bin = git_only_path();

    let out = doctor(repo.path(), home.path(), Some(bin.path()));

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(1), "{stdout}");
    assert!(
        stdout.contains("  node (package.json): node MISSING, npm MISSING"),
        "{stdout}"
    );
    assert!(
        stdout.contains("  - package: node (needed by package.json)"),
        "{stdout}"
    );
}

#[test]
fn present_toolchain_is_ok() {
    let (repo, home) = bare_repo();
    with_identity(repo.path());
    track(repo.path(), "Makefile", "all:\n");
    let bin = git_only_path();
    let make = bin.path().join("make");
    fs::write(&make, "#!/bin/sh\n").expect("fake make");
    fs::set_permissions(&make, std::os::unix::fs::PermissionsExt::from_mode(0o755)).expect("chmod");

    let out = doctor(repo.path(), home.path(), Some(bin.path()));

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(0), "{stdout}");
    assert!(stdout.contains("  make (Makefile): make ok"), "{stdout}");
}

#[test]
fn hosts_are_deduplicated_and_credentials_never_printed() {
    let (repo, home) = bare_repo();
    with_identity(repo.path());
    track(
        repo.path(),
        "package-lock.json",
        "\"https://user:s3cretvalue@registry.example.invalid/a.tgz\"\n\
         \"https://registry.example.invalid/b.tgz\"\n\
         \"git@git.example.invalid:org/repo.git\"\n",
    );

    let out = doctor(repo.path(), home.path(), None);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(0), "{stdout}");
    let listed = stdout
        .lines()
        .filter(|line| *line == "  registry.example.invalid")
        .count();
    assert_eq!(listed, 1, "{stdout}");
    assert!(
        stdout.contains("  - host: registry.example.invalid"),
        "{stdout}"
    );
    assert!(stdout.contains("  - host: git.example.invalid"), "{stdout}");
    assert!(!stdout.contains("s3cretvalue"), "{stdout}");
}

#[test]
fn stale_index_lock_is_a_finding() {
    let (repo, home) = bare_repo();
    with_identity(repo.path());
    fs::write(repo.path().join(".git/index.lock"), "").expect("lock");

    let out = doctor(repo.path(), home.path(), None);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(1), "{stdout}");
    assert!(
        stdout.contains("  stale index.lock with no live git process"),
        "{stdout}"
    );
}

#[test]
fn merge_in_progress_is_a_finding() {
    let (repo, home) = bare_repo();
    with_identity(repo.path());
    fs::write(repo.path().join(".git/MERGE_HEAD"), "0\n").expect("marker");

    let out = doctor(repo.path(), home.path(), None);

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(1), "{stdout}");
    assert!(stdout.contains("  merge in progress"), "{stdout}");
}

#[test]
fn one_ask_block_batches_identity_packages_and_hosts() {
    let (repo, home) = bare_repo();
    track(
        repo.path(),
        "package.json",
        "\"https://registry.example.invalid/x\"\n",
    );
    let bin = git_only_path();

    let out = doctor(repo.path(), home.path(), Some(bin.path()));

    let stdout = text(&out);
    assert_eq!(stdout.matches(ASK_TITLE).count(), 1, "{stdout}");
    let (_, block) = stdout.split_once(ASK_TITLE).expect("ask block");
    assert!(block.contains("git identity"), "{block}");
    assert!(block.contains("package: node"), "{block}");
    assert!(block.contains("package: npm"), "{block}");
    assert!(block.contains("host: registry.example.invalid"), "{block}");
}
