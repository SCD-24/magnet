//! The pure parts of a merge of sub-agent branches: what the call answers, the rule of a target
//! branch name, and the strict reading of what git printed.
//!
//! Every answer arrives in devflow's output form: git's lines printed again with one newline
//! after each, so one extra newline follows the last NUL of a `-z` answer, and an answer devflow
//! cut ends in its note line `<n> items left out; full output: <path>`. Exactly one trailing
//! newline is removed; the note line is never data.

use super::super::target::is_commit_id;
use super::super::{WorkspaceError, Ws};

/// How many conflicting paths one result names.
pub(super) const MAX_CONFLICT_FILES: usize = 50;
/// The longest conflicting path that is named, in bytes.
pub(super) const MAX_CONFLICT_PATH_BYTES: usize = 300;
/// The longest target branch name, in bytes.
const MAX_TARGET_BYTES: usize = 200;
/// What devflow's note line holds after its count.
const NOTE: &str = " items left out; full output: ";

/// What a merge call did with one branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchOutcome {
    /// Its commit is in the target.
    Merged,
    /// It conflicts with the target.
    Conflict,
    /// Its folder holds uncommitted changes, or its HEAD is detached or not on its own branch.
    Uncommitted,
    /// No such branch.
    Missing,
    /// Git refused the merge for another reason.
    Failed,
    /// Not tried, or undone because the target could not be moved.
    Skipped,
}

impl BranchOutcome {
    /// Every outcome with the name a stored answer holds it under.
    const NAMES: [(Self, &'static str); 6] = [
        (Self::Merged, "merged"),
        (Self::Conflict, "conflict"),
        (Self::Uncommitted, "uncommitted"),
        (Self::Missing, "missing"),
        (Self::Failed, "failed"),
        (Self::Skipped, "skipped"),
    ];

    /// The name a stored answer holds this outcome under.
    pub(super) fn name(self) -> &'static str {
        let found = Self::NAMES.iter().find(|(outcome, _)| *outcome == self);
        found.map_or("", |(_, name)| name)
    }

    /// The outcome a stored answer holds under `name`.
    pub(super) fn named(name: &str) -> Option<Self> {
        let found = Self::NAMES.iter().find(|(_, known)| *known == name);
        found.map(|(outcome, _)| *outcome)
    }
}

/// What a merge call did to the target branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetOutcome {
    /// The branch moved.
    Updated,
    /// Nothing was merged.
    Unchanged,
    /// The branch is checked out with changes in the way, or it moved meanwhile.
    Busy,
}

impl TargetOutcome {
    /// Every target outcome with the name a stored answer holds it under.
    const NAMES: [(Self, &'static str); 3] = [
        (Self::Updated, "updated"),
        (Self::Unchanged, "unchanged"),
        (Self::Busy, "busy"),
    ];

    /// The name a stored answer holds this outcome under.
    pub(super) fn name(self) -> &'static str {
        let found = Self::NAMES.iter().find(|(outcome, _)| *outcome == self);
        found.map_or("", |(_, name)| name)
    }

    /// The outcome a stored answer holds under `name`.
    pub(super) fn named(name: &str) -> Option<Self> {
        let found = Self::NAMES.iter().find(|(_, known)| *known == name);
        found.map(|(outcome, _)| *outcome)
    }
}

/// The result of one branch of a merge call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchResult {
    /// The sub-agent whose branch this is, as the request named it.
    pub sub_agent_id: String,
    /// What happened to its branch.
    pub outcome: BranchOutcome,
    /// The conflicting paths of a conflict: at most 50, of at most 300 bytes each.
    pub conflict_files: Vec<String>,
    /// Whether `conflict_files` was cut short.
    pub conflict_files_truncated: bool,
}

/// What a merge call answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorkspaces {
    /// What happened to the target branch.
    pub target: TargetOutcome,
    /// The target branch's commit after the call.
    pub head_sha: String,
    /// One result per branch, in request order.
    pub results: Vec<BranchResult>,
}

/// Whether `target` may be merged into: a branch name of 1 to 200 bytes that is no option, holds
/// nothing git gives a meaning in a revision, and is no sub-agent's branch.
pub(super) fn target_ok(target: &str) -> bool {
    let bad = |c: char| c.is_whitespace() || c.is_control() || r"~^:?*[\".contains(c);
    (1..=MAX_TARGET_BYTES).contains(&target.len())
        && !target.starts_with('-')
        && !target.starts_with("sub/")
        && !target.contains(bad)
        && !target.contains("..")
        && !target.ends_with('/')
        // A rule of ref names, in this exact case: no file extension is meant.
        && target.strip_suffix(".lock").is_none()
}

/// What devflow printed as text, without the one newline it adds; `None` when the host cut it
/// (`truncated`) or it is not UTF-8.
fn text_of(stdout: &[u8], truncated: bool) -> Option<&str> {
    let text = std::str::from_utf8(stdout).ok().filter(|_| !truncated)?;
    Some(text.strip_suffix('\n').unwrap_or(text))
}

/// Whether `line` is the note devflow ends a cut answer with.
fn is_note(line: &str) -> bool {
    let digits = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    line.split_once(NOTE)
        .is_some_and(|(n, path)| digits(n) && !path.is_empty())
}

/// The folder where the branch `target_ref` (a full ref name) is checked out, read from the
/// answer of `worktree list --porcelain -z`; `None` when it is checked out nowhere. The path is
/// the agent's text and is not checked here. Refused: an answer that is cut, is not UTF-8 or
/// does not end in NUL, a block that is not ended or does not start with `worktree <path>`, and
/// the branch in two blocks. The fields `HEAD`, `bare`, `detached`, `locked` and `prunable` are
/// accepted without being read, like any field that is not known.
pub(super) fn checkout_of(stdout: &[u8], truncated: bool, target_ref: &str) -> Ws<Option<String>> {
    let text = text_of(stdout, truncated).ok_or(WorkspaceError::Refused)?;
    if !(text.is_empty() || text.ends_with('\0')) {
        return Err(WorkspaceError::Refused);
    }
    let fields: Vec<&str> = text.split_terminator('\0').collect();
    // Every block ends at an empty field, the last one too.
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

/// The tree a clean `merge-tree --write-tree` printed: exactly one line that is a tree id.
pub(super) fn tree_of(stdout: &[u8], truncated: bool) -> Option<String> {
    let text = text_of(stdout, truncated)?;
    is_commit_id(text).then(|| text.to_string())
}

/// The conflicting paths a failed `merge-tree --write-tree --name-only --no-messages` printed,
/// and whether the list is cut short: a tree id line, then at least one path line. `None` for
/// anything else. devflow's note as the last line is dropped and cuts the list; so does a path
/// that is quoted, holds a control character or U+FFFD, or is longer than 300 bytes, and every
/// path after the 50th.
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
