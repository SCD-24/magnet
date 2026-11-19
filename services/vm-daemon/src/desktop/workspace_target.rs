//! The pure parts of the sub-agent workspaces: the validated target and its folder checks, the
//! request field rules, the strict reading of what git printed, and the idempotency marker.

use std::path::Path;

use super::{PreparedWorkspace, WorkspaceError, Ws};
use crate::error::DesktopError;
use crate::sync::safe_fs;

/// A validated agent (lowercase id), its home and the uid owning it, and the sub-agent's
/// workspace: its path relative to the home and the branch of its worktree.
pub(super) struct Target {
    pub(super) id: String,
    pub(super) home: String,
    pub(super) uid: u32,
    pub(super) rel: String,
    pub(super) branch: String,
}

impl Target {
    /// The workspace as an absolute path.
    pub(super) fn dir(&self) -> String {
        format!("{}/{}", self.home, self.rel)
    }

    /// The full name of the worktree's branch, `refs/heads/sub/<id>`: what git is asked about, so
    /// that a tag or another ref with the short name is never taken for it.
    pub(super) fn branch_ref(&self) -> String {
        format!("refs/heads/{}", self.branch)
    }

    /// The answer for the workspace made as a worktree at `base_sha`, or as a folder (`None`).
    pub(super) fn answer(&self, base_sha: Option<String>) -> PreparedWorkspace {
        let kind = ["folder", "worktree"][usize::from(base_sha.is_some())];
        let branch = base_sha.as_ref().map(|_| self.branch.clone());
        PreparedWorkspace {
            path: format!("~/{}", self.rel),
            kind: kind.to_string(),
            branch: branch.unwrap_or_default(),
            base_sha: base_sha.unwrap_or_default(),
        }
    }

    /// Whether the workspace exists. Refused unless it is then the agent's own directory with no
    /// symlink anywhere in its path.
    pub(super) fn exists(&self) -> Ws<bool> {
        match safe_fs::open_read(Path::new(&self.home), &self.rel) {
            Ok(None) => Ok(false),
            Ok(Some(opened)) if opened.is_dir && opened.uid == self.uid => Ok(true),
            _ => Err(WorkspaceError::Refused),
        }
    }

    /// The absolute path of the agent's repository `rel`, which must be its own directory. It is
    /// the one canonical path of that repository: no link is followed and, by [`repo_rel`], no
    /// segment is redundant.
    pub(super) fn repo(&self, rel: &str) -> Ws<String> {
        match safe_fs::open_read(Path::new(&self.home), rel) {
            // Exactly the path that was checked, never a re-derived one.
            Ok(Some(o)) if o.is_dir && o.uid == self.uid => Ok(format!("{}/{rel}", self.home)),
            _ => Err(invalid("repo_path is not a folder of the agent")),
        }
    }
}

pub(super) fn invalid(m: &str) -> WorkspaceError {
    WorkspaceError::Invalid(m.to_string())
}

pub(super) fn failed(cmd: &str, status: i32) -> WorkspaceError {
    let cmd = cmd.to_string();
    WorkspaceError::Desktop(DesktopError::CommandFailed { cmd, status })
}

pub(super) fn strings(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| (*p).to_string()).collect()
}

/// Whether `s` is a full commit id: 40 or 64 lowercase hex digits.
pub(super) fn is_commit_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The commit id a git command printed, alone on one line; anything else is refused.
pub(super) fn commit_of(stdout: &[u8]) -> Ws<String> {
    let text = std::str::from_utf8(stdout).map_err(|_| WorkspaceError::Refused)?;
    let id = text.strip_suffix('\n').unwrap_or(text);
    if is_commit_id(id) {
        Ok(id.to_string())
    } else {
        Err(WorkspaceError::Refused)
    }
}

/// The repository of `repo_path` relative to the home; `None` when the request names none. After
/// `~/` come one or more segments joined by single `/`, none of them empty, `.` or `..`: one
/// repository has one spelling.
pub(super) fn repo_rel(repo_path: &str) -> Ws<Option<&str>> {
    if repo_path.is_empty() {
        return Ok(None);
    }
    let bad = |c: char| c.is_whitespace() || c.is_control() || matches!(c, '\\' | ':' | ',');
    let plain = |rel: &str| !rel.split('/').any(|s| matches!(s, "" | "." | ".."));
    repo_path
        .strip_prefix("~/")
        .filter(|rel| rel.len() <= 1024 && !rel.contains(bad) && plain(rel))
        .map(Some)
        .ok_or_else(|| invalid("repo_path must be a ~/ path of a folder in the home"))
}

pub(super) fn base_ref_ok(base_ref: &str) -> bool {
    let bad = |c: char| c.is_whitespace() || c.is_control();
    let len = base_ref.chars().count();
    (1..=255).contains(&len) && !base_ref.starts_with('-') && !base_ref.contains(bad)
}

pub(super) fn request_id_ok(request_id: &str) -> bool {
    let ok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    (1..=64).contains(&request_id.len()) && request_id.bytes().all(ok)
}

/// The JSON a marker holds for the answer `made`.
pub(super) fn marker_json(made: &PreparedWorkspace) -> String {
    let (path, kind, branch, base_sha) = (&made.path, &made.kind, &made.branch, &made.base_sha);
    serde_json::json!({ "path": path, "kind": kind, "branch": branch, "base_sha": base_sha })
        .to_string()
}

/// The answer a marker holds, when it is a well-formed answer for the workspace of `t`.
pub(super) fn marker_answer(t: &Target, stdout: &[u8]) -> Option<PreparedWorkspace> {
    let json: serde_json::Value = serde_json::from_slice(stdout).ok()?;
    let field = |name: &str| Some(json.get(name)?.as_str()?.to_string());
    let base_sha = Some(field("base_sha")?).filter(|sha| !sha.is_empty());
    let known = PreparedWorkspace {
        path: field("path")?,
        kind: field("kind")?,
        branch: field("branch")?,
        base_sha: base_sha.clone().unwrap_or_default(),
    };
    let sha_ok = base_sha.as_deref().is_none_or(is_commit_id);
    (sha_ok && known == t.answer(base_sha)).then_some(known)
}
