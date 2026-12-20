use super::super::target::is_commit_id;
use super::super::{WorkspaceError, Ws};

pub(super) const MAX_CONFLICT_FILES: usize = 50;
pub(super) const MAX_CONFLICT_PATH_BYTES: usize = 300;
const MAX_TARGET_BYTES: usize = 200;
const NOTE: &str = " items left out; full output: ";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchOutcome {
    Merged,
    Conflict,
    Uncommitted,
    Missing,
    Failed,
    Skipped,
}

impl BranchOutcome {
    const NAMES: [(Self, &'static str); 6] = [
        (Self::Merged, "merged"),
        (Self::Conflict, "conflict"),
        (Self::Uncommitted, "uncommitted"),
        (Self::Missing, "missing"),
        (Self::Failed, "failed"),
        (Self::Skipped, "skipped"),
    ];

    pub(super) fn name(self) -> &'static str {
        let found = Self::NAMES.iter().find(|(outcome, _)| *outcome == self);
        found.map_or("", |(_, name)| name)
    }

    pub(super) fn named(name: &str) -> Option<Self> {
        let found = Self::NAMES.iter().find(|(_, known)| *known == name);
        found.map(|(outcome, _)| *outcome)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetOutcome {
    Updated,
    Unchanged,
    Busy,
}

impl TargetOutcome {
    const NAMES: [(Self, &'static str); 3] = [
        (Self::Updated, "updated"),
        (Self::Unchanged, "unchanged"),
        (Self::Busy, "busy"),
    ];

    pub(super) fn name(self) -> &'static str {
        let found = Self::NAMES.iter().find(|(outcome, _)| *outcome == self);
        found.map_or("", |(_, name)| name)
    }

    pub(super) fn named(name: &str) -> Option<Self> {
        let found = Self::NAMES.iter().find(|(_, known)| *known == name);
        found.map(|(outcome, _)| *outcome)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchResult {
    pub sub_agent_id: String,
    pub outcome: BranchOutcome,
    pub conflict_files: Vec<String>,
    pub conflict_files_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorkspaces {
    pub target: TargetOutcome,
    pub head_sha: String,
    pub results: Vec<BranchResult>,
}

pub(super) fn target_ok(target: &str) -> bool {
    let bad = |c: char| c.is_whitespace() || c.is_control() || r"~^:?*[\".contains(c);
    (1..=MAX_TARGET_BYTES).contains(&target.len())
        && !target.starts_with('-')
        && !target.starts_with("sub/")
        && !target.contains(bad)
        && !target.contains("..")
        && !target.ends_with('/')
        && target.strip_suffix(".lock").is_none()
}

fn text_of(stdout: &[u8], truncated: bool) -> Option<&str> {
    let text = std::str::from_utf8(stdout).ok().filter(|_| !truncated)?;
    Some(text.strip_suffix('\n').unwrap_or(text))
}

fn is_note(line: &str) -> bool {
    let digits = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    line.split_once(NOTE)
        .is_some_and(|(n, path)| digits(n) && !path.is_empty())
}

pub(super) fn checkout_of(stdout: &[u8], truncated: bool, target_ref: &str) -> Ws<Option<String>> {
    let text = text_of(stdout, truncated).ok_or(WorkspaceError::Refused)?;
    if !(text.is_empty() || text.ends_with('\0')) {
        return Err(WorkspaceError::Refused);
    }
    let fields: Vec<&str> = text.split_terminator('\0').collect();
    let Some((last, blocks)) = fields.split_last() else {
        return Ok(None);
    };
    if !last.is_empty() {
        return Err(WorkspaceError::Refused);
    }
    let mut found = None;
    for block in blocks.split(|field| field.is_empty()) {
        let path = block
            .first()
            .and_then(|first| first.strip_prefix("worktree "));
        let path = path.filter(|path| !path.is_empty());
        let path = path.ok_or(WorkspaceError::Refused)?;
        let on_target = |field: &&str| field.strip_prefix("branch ") == Some(target_ref);
        if block[1..].iter().any(on_target) {
            if found.is_some() {
                return Err(WorkspaceError::Refused);
            }
            found = Some(path.to_string());
        }
    }
    Ok(found)
}

pub(super) fn tree_of(stdout: &[u8], truncated: bool) -> Option<String> {
    let text = text_of(stdout, truncated)?;
    is_commit_id(text).then(|| text.to_string())
}

pub(super) fn conflict_of(stdout: &[u8], truncated: bool) -> Option<(Vec<String>, bool)> {
    let text = text_of(stdout, truncated)?;
    let mut lines: Vec<&str> = text.split('\n').collect();
    if !is_commit_id(lines.remove(0)) {
        return None;
    }
    let mut cut = lines.last().is_some_and(|line| is_note(line));
    if cut {
        lines.pop();
    }
    if lines.is_empty() || lines.iter().any(|line| line.is_empty()) {
        return None;
    }
    let mut paths = Vec::new();
    for line in lines {
        let unreadable = |c: char| c.is_control() || c == '\u{FFFD}';
        let named = !line.starts_with('"')
            && !line.contains(unreadable)
            && line.len() <= MAX_CONFLICT_PATH_BYTES
            && paths.len() < MAX_CONFLICT_FILES;
        if named {
            paths.push(line.to_string());
        } else {
            cut = true;
        }
    }
    Some((paths, cut))
}
