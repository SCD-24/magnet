//! `devflow map` facts, the line cap and `devflow map --check` staleness.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

const MAX_LINES: usize = 60;
const MANY_FOLDERS: usize = 80;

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

fn text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn write(dir: &Path, name: &str, body: &str) {
    let path = dir.join(name);
    fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
    fs::write(path, body).expect("write");
}

fn commit_all(dir: &Path) {
    git(dir, &["add", "-A"]);
    git(
        dir,
        &[
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.invalid",
            "commit",
            "-q",
            "-m",
            "c",
        ],
    );
}

/// A committed repo with small manifests, plus a separate HOME.
fn repo() -> (TempDir, TempDir) {
    let repo = TempDir::new().expect("repo");
    let home = TempDir::new().expect("home");
    git(repo.path(), &["init", "-q"]);
    let dir = repo.path();
    write(
        dir,
        "package.json",
        r#"{"scripts":{"build":"x","test":"y"}}"#,
    );
    write(dir, "Makefile", "lint:\n\techo\nVAR := 1\n.PHONY: lint\n");
    write(dir, "justfile", "check:\n  echo\n");
    write(dir, "Cargo.toml", "[workspace]\nmembers = [\"crates/a\"]\n");
    write(dir, "src/main.rs", "fn main() {}\n");
    write(dir, "src/lib.ts", "export {}\n");
    write(dir, "README.md", "hi\n");
    write(dir, "AGENTS.md", "rules\n");
    write(dir, ".github/workflows/ci.yml", "on: push\n");
    write(dir, "node_modules/dep/index.js", "x\n");
    write(dir, ".gitignore", "ignored.txt\n");
    write(dir, "ignored.txt", "x\n");
    commit_all(dir);
    (repo, home)
}

fn paths_file(home: &Path, lines: &str) -> String {
    let path = home.join("paths.txt");
    fs::write(&path, lines).expect("paths");
    path.display().to_string()
}

#[test]
fn map_prints_facts_from_tracked_files_only() {
    let (repo, home) = repo();
    let out = devflow(repo.path(), home.path(), &["map"]);
    let shown = text(&out);
    assert_eq!(out.status.code(), Some(0), "{shown}");
    for fact in [
        "HEAD ",
        "Rust 1",
        "TypeScript 1",
        "src 2",
        "package.json",
        "npm run build",
        "npm run test",
        "make lint",
        "just check",
        "cargo workspace member crates/a",
        "README.md",
        "AGENTS.md",
        ".github/workflows/ci.yml",
    ] {
        assert!(shown.contains(fact), "missing {fact:?} in\n{shown}");
    }
    assert!(!shown.contains("node_modules") && !shown.contains("ignored.txt"));
    assert!(!shown.contains("make VAR") && !shown.contains("make .PHONY"));
    assert!(home.path().join(".devflow").is_dir());
}

#[test]
fn map_prints_at_most_sixty_lines() {
    let (repo, home) = repo();
    for n in 0..MANY_FOLDERS {
        write(repo.path(), &format!("d{n}/f.md"), "x\n");
        write(repo.path(), &format!("AGENT{n}.md"), "x\n");
    }
    commit_all(repo.path());
    let shown = text(&devflow(repo.path(), home.path(), &["map"]));
    assert!(shown.lines().count() <= MAX_LINES, "{shown}");
}

#[test]
fn check_is_fresh_right_after_map() {
    let (repo, home) = repo();
    devflow(repo.path(), home.path(), &["map"]);
    let list = paths_file(home.path(), "src/main.rs\n");
    let out = devflow(repo.path(), home.path(), &["map", "--check", &list]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out));
}

#[test]
fn check_is_stale_after_a_manifest_change() {
    let (repo, home) = repo();
    devflow(repo.path(), home.path(), &["map"]);
    write(repo.path(), "package.json", r#"{"scripts":{"build":"z"}}"#);
    let list = paths_file(home.path(), "");
    let out = devflow(repo.path(), home.path(), &["map", "--check", &list]);
    assert_eq!(out.status.code(), Some(1));
    assert!(text(&out).contains("manifest changed: package.json"));
}

#[test]
fn check_is_fresh_after_an_ordinary_source_change() {
    let (repo, home) = repo();
    devflow(repo.path(), home.path(), &["map"]);
    write(repo.path(), "src/main.rs", "fn main() { let _x = 1; }\n");
    write(repo.path(), "src/extra.rs", "\n");
    commit_all(repo.path());
    let list = paths_file(home.path(), "src/main.rs\n");
    let out = devflow(repo.path(), home.path(), &["map", "--check", &list]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out));
}

#[test]
fn check_is_stale_when_a_top_level_folder_appears() {
    let (repo, home) = repo();
    devflow(repo.path(), home.path(), &["map"]);
    write(repo.path(), "docs/a.md", "x\n");
    commit_all(repo.path());
    let list = paths_file(home.path(), "");
    let out = devflow(repo.path(), home.path(), &["map", "--check", &list]);
    assert_eq!(out.status.code(), Some(1));
    assert!(text(&out).contains("top-level folders changed"));
}

#[test]
fn check_is_stale_when_a_listed_path_is_gone() {
    let (repo, home) = repo();
    devflow(repo.path(), home.path(), &["map"]);
    let list = paths_file(home.path(), "src/main.rs\nsrc/gone.rs\n");
    let out = devflow(repo.path(), home.path(), &["map", "--check", &list]);
    assert_eq!(out.status.code(), Some(1));
    assert!(text(&out).contains("listed path is gone: src/gone.rs"));
}

#[test]
fn check_exits_one_without_a_map() {
    let (repo, home) = repo();
    let list = paths_file(home.path(), "");
    let out = devflow(repo.path(), home.path(), &["map", "--check", &list]);
    assert_eq!(out.status.code(), Some(1));
    assert!(text(&out).contains("no map.json"));
}
