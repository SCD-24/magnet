//! `devflow worktrees` and `--prune`: worktree listing and safe removal.

use std::path::{Path, PathBuf};

use serde_json::json;

use crate::cli::Ctx;
use crate::git;
use crate::out::{Fail, Report};

const PRUNE_FLAG: &str = "--prune";
const BRANCH_PREFIX: &str = "refs/heads/";

/// Which worktree of the repo this is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Main,
    Current,
    Linked,
}

/// One entry of `git worktree list --porcelain`, with its state.
struct Worktree {
    path: PathBuf,
    /// Short branch name; `None` when detached or bare.
    branch: Option<String>,
    role: Role,
    clean: bool,
    merged: bool,
}

impl Worktree {
    fn branch_label(&self) -> &str {
        self.branch.as_deref().unwrap_or("(detached)")
    }

    fn state(&self) -> String {
        format!(
            "{} | {} | {}{}",
            self.branch_label(),
            if self.clean { "clean" } else { "dirty" },
            if self.merged { "merged" } else { "unmerged" },
            if self.role == Role::Main {
                " | main worktree"
            } else {
                ""
            },
        )
    }

    /// Why this worktree must stay, or `None` when prune may remove it.
    fn keep_reason(&self) -> Option<&'static str> {
        if self.role == Role::Main {
            Some("main worktree")
        } else if self.role == Role::Current {
            Some("current worktree")
        } else if !self.clean {
            Some("uncommitted or untracked files")
        } else if self.branch.is_none() {
            Some("no branch (detached)")
        } else if !self.merged {
            Some("branch not merged into the current branch")
        } else {
            None
        }
    }
}

/// `devflow worktrees [--prune]`.
pub fn run(ctx: &Ctx, args: &[String]) -> Result<Report, Fail> {
    let prune = match args {
        [] => false,
        [flag] if flag == PRUNE_FLAG => true,
        _ => return Err(Fail::usage("usage: devflow worktrees [--prune]")),
    };
    let trees = list(ctx)?;
    let items = if prune {
        prune_all(ctx, &trees)?
    } else {
        trees
            .iter()
            .map(|tree| format!("{} | {}", tree.path.display(), tree.state()))
            .collect()
    };
    Ok(Report {
        head: Vec::new(),
        items,
        data: json!({ "worktrees": data(&trees), "prune": prune }),
        findings: false,
    })
}

fn data(trees: &[Worktree]) -> Vec<serde_json::Value> {
    trees
        .iter()
        .map(|tree| {
            json!({
                "path": tree.path, "branch": tree.branch, "main": tree.role == Role::Main,
                "clean": tree.clean, "merged": tree.merged,
            })
        })
        .collect()
}

fn prune_all(ctx: &Ctx, trees: &[Worktree]) -> Result<Vec<String>, Fail> {
    let mut lines = Vec::new();
    for tree in trees {
        let shown = tree.path.display();
        match tree.keep_reason() {
            Some(reason) => lines.push(format!("kept {shown}: {reason}")),
            None => lines.push(remove(ctx, tree)?),
        }
    }
    Ok(lines)
}

/// Plain `git worktree remove` (no --force): git itself refuses a dirty or locked tree.
fn remove(ctx: &Ctx, tree: &Worktree) -> Result<String, Fail> {
    let shown = tree.path.display();
    let out = git::run(
        &ctx.repo.root,
        &[
            "worktree".as_ref(),
            "remove".as_ref(),
            tree.path.as_os_str(),
        ],
    )?;
    if out.success() {
        return Ok(format!("removed {shown}"));
    }
    Ok(format!("kept {shown}: git refused: {}", out.stderr.trim()))
}

fn list(ctx: &Ctx) -> Result<Vec<Worktree>, Fail> {
    let out = git::run(&ctx.repo.root, &["worktree", "list", "--porcelain"])?;
    if !out.success() {
        return Err(Fail::usage(format!(
            "git worktree list failed: {}",
            out.stderr.trim()
        )));
    }
    let mut trees = Vec::new();
    for (index, block) in out.stdout.split("\n\n").enumerate() {
        if let Some(tree) = inspect(ctx, block, index == 0)? {
            trees.push(tree);
        }
    }
    Ok(trees)
}

fn inspect(ctx: &Ctx, block: &str, main: bool) -> Result<Option<Worktree>, Fail> {
    let Some(path) = block.lines().find_map(|l| l.strip_prefix("worktree ")) else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    let branch = block
        .lines()
        .find_map(|l| l.strip_prefix("branch "))
        .map(|name| name.strip_prefix(BRANCH_PREFIX).unwrap_or(name).to_owned());
    let role = role_of(&path, &ctx.repo.root, main);
    let merged = match &branch {
        Some(name) => is_merged(&ctx.repo.root, name)?,
        None => false,
    };
    let clean = is_clean(&path)?;
    Ok(Some(Worktree {
        path,
        branch,
        role,
        clean,
        merged,
    }))
}

fn role_of(path: &Path, current: &Path, main: bool) -> Role {
    if main {
        Role::Main
    } else if same_dir(path, current) {
        Role::Current
    } else {
        Role::Linked
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Clean means `git status --porcelain` prints nothing (untracked files count).
/// A folder git cannot read counts as dirty.
fn is_clean(path: &Path) -> Result<bool, Fail> {
    let out = git::run(path, &["status", "--porcelain"])?;
    Ok(out.success() && out.stdout.trim().is_empty())
}

/// True when `branch` is an ancestor of the current branch's HEAD.
fn is_merged(repo: &Path, branch: &str) -> Result<bool, Fail> {
    let refname = format!("{BRANCH_PREFIX}{branch}");
    let out = git::run(repo, &["merge-base", "--is-ancestor", &refname, "HEAD"])?;
    Ok(out.success())
}
