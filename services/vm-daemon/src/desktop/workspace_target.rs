use std::path::Path;

use super::{PreparedWorkspace, WorkspaceError, Ws};
use crate::error::DesktopError;
use crate::sync::safe_fs;

pub(super) struct Target {
    pub(super) id: String,
    pub(super) home: String,
    pub(super) uid: u32,
    pub(super) rel: String,
    pub(super) branch: String,
}

impl Target {
    pub(super) fn dir(&self) -> String {
        format!("{}/{}", self.home, self.rel)
    }

    pub(super) fn branch_ref(&self) -> String {
        format!("refs/heads/{}", self.branch)
    }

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

    pub(super) fn exists(&self) -> Ws<bool> {
        match safe_fs::open_read(Path::new(&self.home), &self.rel) {
            Ok(None) => Ok(false),
            Ok(Some(opened)) if opened.is_dir && opened.uid == self.uid => Ok(true),
            _ => Err(WorkspaceError::Refused),
        }
    }

    pub(super) fn repo(&self, rel: &str) -> Ws<String> {
        match safe_fs::open_read(Path::new(&self.home), rel) {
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

pub(super) fn is_commit_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn commit_of(stdout: &[u8]) -> Ws<String> {
    let text = std::str::from_utf8(stdout).map_err(|_| WorkspaceError::Refused)?;
    let id = text.strip_suffix('\n').unwrap_or(text);
    if is_commit_id(id) {
        Ok(id.to_string())
    } else {
        Err(WorkspaceError::Refused)
    }
}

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

pub(super) fn marker_json(made: &PreparedWorkspace) -> String {
    let (path, kind, branch, base_sha) = (&made.path, &made.kind, &made.branch, &made.base_sha);
    serde_json::json!({ "path": path, "kind": kind, "branch": branch, "base_sha": base_sha })
        .to_string()
}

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
