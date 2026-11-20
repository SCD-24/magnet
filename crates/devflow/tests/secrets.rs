//! `devflow secrets`: added lines only, rule names and lines, never the value.
//! Secret-looking text is assembled at run time from parts.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

const RANGE: &str = "HEAD~1..HEAD";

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

fn commit(repo: &Path, files: &[(&str, &str)]) {
    for (name, text) in files {
        fs::write(repo.join(name), text).expect("write file");
    }
    git(repo, &["add", "-A"]);
    git(repo, &["commit", "-q", "-m", "change"]);
}

/// A repo with an identity, a first commit holding `first`, then a second holding `second`.
fn repo_with(first: &[(&str, &str)], second: &[(&str, &str)]) -> (TempDir, TempDir) {
    let repo = TempDir::new().expect("temp repo");
    let home = TempDir::new().expect("temp home");
    git(repo.path(), &["init", "-q"]);
    git(repo.path(), &["config", "user.name", "Test"]);
    git(
        repo.path(),
        &["config", "user.email", "test@example.invalid"],
    );
    commit(repo.path(), first);
    commit(repo.path(), second);
    (repo, home)
}

fn scan(repo: &TempDir, home: &TempDir) -> (i32, String) {
    let out = devflow(repo.path(), home.path(), &["secrets", RANGE]);
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    (out.status.code().expect("exit code"), text)
}

fn private_key_line() -> String {
    ["-----BEGIN RSA ", "PRIVATE", " KEY-----"].concat()
}

fn aws_key() -> String {
    ["AK", "IA", "ABCDEFGHIJKLMNOP"].concat()
}

fn github_token() -> String {
    ["gh", "p_", &"aB3dE5gH7j".repeat(4)].concat()
}

fn assigned_password() -> String {
    ["pass", "word = \"", "correct-horse-battery", "\""].concat()
}

#[test]
fn flags_each_rule_with_file_line_and_name_but_not_the_value() {
    let added = format!(
        "# header\n{}\nkey = {}\nlet t = \"{}\"\n{}\n",
        private_key_line(),
        aws_key(),
        github_token(),
        assigned_password()
    );
    let (repo, home) = repo_with(&[("a.txt", "x\n")], &[("conf.txt", &added)]);
    let (code, out) = scan(&repo, &home);
    assert_eq!(code, 1, "{out}");
    for expected in [
        "conf.txt:2 private-key-block",
        "conf.txt:3 aws-access-key-id",
        "conf.txt:4 github-token",
        "conf.txt:5 secret-assignment",
    ] {
        assert!(out.contains(expected), "missing {expected} in {out}");
    }
    for value in [
        aws_key(),
        github_token(),
        "correct-horse-battery".to_owned(),
    ] {
        assert!(!out.contains(&value), "value leaked: {out}");
    }
}

#[test]
fn flags_a_long_random_string_in_an_assignment_but_not_a_repeated_one() {
    let random = ["Zk9fQ2", "xT7vLm", "P4sWb8", "NrY3cH", "dJ6uEa", "Gq1oXi"].concat();
    let dull = "a".repeat(random.len());
    let added = format!("value = \"{random}\"\nother = \"{dull}\"\n");
    let (repo, home) = repo_with(&[("a.txt", "x\n")], &[("v.txt", &added)]);
    let (code, out) = scan(&repo, &home);
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("v.txt:1 high-entropy-assignment"), "{out}");
    assert!(!out.contains("v.txt:2"), "{out}");
    assert!(!out.contains(&random), "value leaked: {out}");
}

#[test]
fn reports_only_added_lines_and_their_new_line_numbers() {
    let old = format!("{}\n", aws_key());
    let new = format!("first\nsecond\n{}\n", assigned_password());
    let (repo, home) = repo_with(
        &[("old.txt", &old), ("n.txt", "keep\n")],
        &[("n.txt", &new)],
    );
    let (code, out) = scan(&repo, &home);
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("n.txt:3 secret-assignment"), "{out}");
    assert!(!out.contains("old.txt"), "{out}");
}

#[test]
fn removed_secrets_and_clean_diffs_exit_zero() {
    let old = format!("{}\n", aws_key());
    let (repo, home) = repo_with(&[("s.txt", &old)], &[("s.txt", "clean\n")]);
    let (code, out) = scan(&repo, &home);
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("0 finding(s)"), "{out}");
}

#[test]
fn scans_a_bare_repository() {
    let added = format!("key = {}\n", aws_key());
    let (repo, home) = repo_with(&[("a.txt", "x\n")], &[("k.txt", &added)]);
    let outer = TempDir::new().expect("outer");
    let source = repo.path().display().to_string();
    git(
        outer.path(),
        &["clone", "-q", "--bare", &source, "bare.git"],
    );
    let bare = outer.path().join("bare.git").display().to_string();
    let out = devflow(
        home.path(),
        home.path(),
        &["--repo", &bare, "secrets", RANGE],
    );
    let text = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(1), "{text}");
    assert!(text.contains("k.txt:1 aws-access-key-id"), "{text}");
}

#[test]
fn a_grafts_file_is_refused() {
    let (repo, home) = repo_with(&[("a.txt", "x\n")], &[("b.txt", "y\n")]);
    fs::create_dir_all(repo.path().join(".git/info")).expect("info");
    fs::write(repo.path().join(".git/info/grafts"), "x\n").expect("grafts");
    let out = devflow(repo.path(), home.path(), &["secrets", RANGE]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{err}");
    assert_eq!(err.trim(), "refused: grafts or a shallow repository");
}

#[test]
fn machine_prints_every_finding_past_the_output_cap() {
    let lines = format!("k = {}\n", aws_key()).repeat(400);
    let (repo, home) = repo_with(&[("a.txt", "x\n")], &[("k.txt", &lines)]);
    let out = devflow(repo.path(), home.path(), &["secrets", "--machine", RANGE]);
    assert_eq!(out.status.code(), Some(1));
    let all: serde_json::Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(
        all["data"]["findings"].as_array().expect("findings").len(),
        400
    );
    assert_eq!(all["exit"], 1);
    assert!(!String::from_utf8_lossy(&out.stdout).contains(&aws_key()));
}

#[test]
fn a_bad_range_or_no_range_is_a_usage_error() {
    let (repo, home) = repo_with(&[("a.txt", "x\n")], &[("b.txt", "y\n")]);
    for args in [
        vec!["secrets", "no-such-ref"],
        vec!["secrets"],
        vec!["secrets", "--stat"],
    ] {
        let out = devflow(repo.path(), home.path(), &args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
    }
}
