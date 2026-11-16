//! `devflow worktrees` listing and `--prune`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use tempfile::TempDir;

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

fn stdout(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn commit(dir: &Path, message: &str) {
    git(dir, &["commit", "-q", "--allow-empty", "-m", message]);
}

struct Fixture {
    repo: PathBuf,
    home: TempDir,
    // Keeps the temp folders alive; the main repo lives in `root`.
    _root: TempDir,
    other: TempDir,
}

/// A repo with one commit, an empty HOME and a folder for linked worktrees.
fn fixture() -> Fixture {
    let root = TempDir::new().expect("root");
    let repo = root.path().join("main");
    fs::create_dir(&repo).expect("repo dir");
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.invalid"]);
    commit(&repo, "first");
    Fixture {
        repo,
        home: TempDir::new().expect("home"),
        _root: root,
        other: TempDir::new().expect("other"),
    }
}

impl Fixture {
    /// Adds a linked worktree on a new branch; returns its path.
    fn add(&self, name: &str) -> PathBuf {
        let path = self.other.path().join(name);
        let path_text = path.display().to_string();
        git(
            &self.repo,
            &["worktree", "add", "-q", "-b", name, &path_text],
        );
        path
    }

    fn prune(&self) -> String {
        let out = devflow(&self.repo, self.home.path(), &["worktrees", "--prune"]);
        assert_eq!(out.status.code(), Some(0), "{}", stdout(&out));
        stdout(&out)
    }
}

#[test]
fn lists_branch_clean_and_merged_state() {
    let fx = fixture();
    let dirty = fx.add("dirty");
    fs::write(dirty.join("note.txt"), "x").expect("write");
    let ahead = fx.add("ahead");
    commit(&ahead, "more");
    let text = stdout(&devflow(&fx.repo, fx.home.path(), &["worktrees"]));
    assert!(
        text.contains("main | clean | merged | main worktree"),
        "{text}"
    );
    assert!(text.contains("dirty | dirty | merged"), "{text}");
    assert!(text.contains("ahead | clean | unmerged"), "{text}");
}

#[test]
fn prune_removes_clean_merged_worktree() {
    let fx = fixture();
    let path = fx.add("done");
    let text = fx.prune();
    assert!(
        text.contains(&format!("removed {}", path.display())),
        "{text}"
    );
    assert!(!path.exists());
}

#[test]
fn prune_keeps_dirty_worktree() {
    let fx = fixture();
    let path = fx.add("wip");
    fs::write(path.join("untracked.txt"), "x").expect("write");
    let text = fx.prune();
    assert!(text.contains("uncommitted or untracked files"), "{text}");
    assert!(path.exists());
}

#[test]
fn prune_keeps_unmerged_worktree_and_its_branch() {
    let fx = fixture();
    let path = fx.add("feature");
    commit(&path, "feature work");
    let text = fx.prune();
    assert!(text.contains("branch not merged"), "{text}");
    assert!(path.exists());
    git(
        &fx.repo,
        &["rev-parse", "--verify", "-q", "refs/heads/feature"],
    );
}

#[test]
fn prune_never_removes_main_worktree() {
    let fx = fixture();
    let text = fx.prune();
    assert!(
        text.contains(&format!(
            "kept {}: main worktree",
            fx.repo.canonicalize().unwrap().display()
        )),
        "{text}"
    );
    assert!(fx.repo.join(".git").exists());
}

#[test]
fn unknown_argument_is_a_usage_error() {
    let fx = fixture();
    let out = devflow(&fx.repo, fx.home.path(), &["worktrees", "--force"]);
    assert_eq!(out.status.code(), Some(2));
}
