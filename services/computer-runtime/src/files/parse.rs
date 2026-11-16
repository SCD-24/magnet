//! Parsing of `files@1` calls and scoping of their paths.
//!
//! A path without a leading `/` is relative to the agent's folder `agents/<agent_id>/`. For
//! `read`, `list`, `grep` and `glob` only, a single leading `/` makes the rest relative to the user's shared
//! root instead (`/notes.txt` is the stored path `notes.txt`), with the same validation of the
//! rest. `write`, `edit` and `delete` accept it too.

use serde_json::{Map, Value};

use super::search::{DEFAULT_RESULTS, MAX_GLOB_RESULTS, MAX_GREP_RESULTS};
use super::{PinnedRef, MAX_READ_CHARS, PATH_OUTSIDE, TOOL_PREFIX};
use crate::shared::may_write;
use crate::shared_path::{self, PathError};

/// Expected-failure code of a `~` or `~/...` path that did not make a valid home call (for
/// example `view`, or arguments a home call does not take): it is refused, never stored.
pub(crate) const HOME_CALL_INVALID: &str = "invalid_home_call";

/// A parsed `files@1` call. Paths are still relative to the agent's folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// `files@1:read`
    Read {
        /// Relative path.
        path: String,
        /// First character to return.
        offset: usize,
        /// Most characters to return.
        max_chars: usize,
    },
    /// `files@1:view`
    View {
        /// The attachment, as the task's message pins it.
        pin: PinnedRef,
        /// First character to return of a text file.
        offset: usize,
        /// Most characters to return of a text file.
        max_chars: usize,
    },
    /// `files@1:list`
    List {
        /// Relative path prefix; empty lists the whole folder.
        prefix: String,
        /// Relative path after which the page starts.
        cursor: Option<String>,
    },
    /// `files@1:write`
    Write {
        /// Relative path.
        path: String,
        /// New UTF-8 content.
        content: String,
        /// Version the file must have (0: must not exist).
        expected_version: Option<i32>,
    },
    /// `files@1:delete`
    Delete {
        /// Relative path.
        path: String,
        /// Version the file must have.
        expected_version: Option<i32>,
    },
    /// `files@1:edit`
    Edit(Edit),
    /// `files@1:grep`
    Grep(Search),
    /// `files@1:glob`
    Glob(Search),
}

/// The arguments of a `grep` or `glob` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Search {
    /// Relative folder prefix; empty searches the whole agent folder.
    pub path: String,
    /// Regular expression (`grep`) or glob (`glob`).
    pub pattern: String,
    /// Match case-insensitively (`grep` only; always false for `glob`).
    pub ignore_case: bool,
    /// Most results to return, already clamped to the action's cap.
    pub max_results: usize,
}

/// The arguments of an `edit` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edit {
    /// Relative path.
    pub path: String,
    /// The exact text to replace; never empty.
    pub old_string: String,
    /// Its replacement.
    pub new_string: String,
    /// Version the file must have.
    pub expected_version: Option<i32>,
}

/// `None` when the key is absent or null, `Some(None)` is never produced: a present value of the
/// wrong type makes the whole parse fail.
#[allow(clippy::option_option)]
fn opt<T>(
    obj: &Map<String, Value>,
    key: &str,
    f: impl Fn(&Value) -> Option<T>,
) -> Option<Option<T>> {
    match obj.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(v) => f(v).map(Some),
    }
}

fn string(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn count(v: &Value) -> Option<usize> {
    v.as_u64().and_then(|n| usize::try_from(n).ok())
}

fn version(v: &Value) -> Option<i32> {
    v.as_u64().and_then(|n| i32::try_from(n).ok())
}

/// The `grep` or `glob` arguments of `obj`; `max_results` must be at least 1 and is clamped to
/// `cap`.
fn search_of(obj: &Map<String, Value>, cap: usize) -> Option<Search> {
    let max_results = match opt(obj, "max_results", count)? {
        Some(0) => return None,
        n => n.unwrap_or(DEFAULT_RESULTS).min(cap),
    };
    Some(Search {
        path: opt(obj, "path", string)?.unwrap_or_default(),
        pattern: opt(obj, "pattern", string).flatten()?,
        ignore_case: opt(obj, "ignore_case", Value::as_bool)?.unwrap_or(false),
        max_results,
    })
}

/// The `edit` arguments of `obj`; an empty `old_string` is invalid.
fn edit_of(obj: &Map<String, Value>) -> Option<Edit> {
    let old_string = opt(obj, "old_string", string).flatten()?;
    if old_string.is_empty() {
        return None;
    }
    Some(Edit {
        path: opt(obj, "path", string).flatten()?,
        old_string,
        new_string: opt(obj, "new_string", string).flatten()?,
        expected_version: opt(obj, "expected_version", version)?,
    })
}

/// Maps a pinned `files@1:*` tool reference and its arguments to an action. `None` for anything
/// this module cannot perform: an unknown tool, a missing or mistyped argument, an extra key.
#[must_use]
pub fn action_of(tool_ref: &str, arguments: &Value) -> Option<Action> {
    let name = tool_ref.strip_prefix(TOOL_PREFIX)?;
    let obj = arguments.as_object()?;
    let allowed: &[&str] = match name {
        "read" => &["path", "offset", "max_chars"],
        "view" => &["path", "version", "sha256", "offset", "max_chars"],
        "list" => &["prefix", "cursor"],
        "write" => &["path", "content", "expected_version"],
        "delete" => &["path", "expected_version"],
        "edit" => &["path", "old_string", "new_string", "expected_version"],
        "grep" => &["path", "pattern", "ignore_case", "max_results"],
        "glob" => &["path", "pattern", "max_results"],
        _ => return None,
    };
    if obj.keys().any(|k| !allowed.contains(&k.as_str())) {
        return None;
    }
    let path = || opt(obj, "path", string).flatten();
    Some(match name {
        "read" => Action::Read {
            path: path()?,
            offset: opt(obj, "offset", count)?.unwrap_or(0),
            max_chars: opt(obj, "max_chars", count)?
                .unwrap_or(MAX_READ_CHARS)
                .clamp(1, MAX_READ_CHARS),
        },
        "view" => Action::View {
            pin: PinnedRef {
                path: path()?,
                version: opt(obj, "version", version).flatten()?,
                sha256: opt(obj, "sha256", string).flatten()?,
            },
            offset: opt(obj, "offset", count)?.unwrap_or(0),
            max_chars: opt(obj, "max_chars", count)?
                .unwrap_or(MAX_READ_CHARS)
                .clamp(1, MAX_READ_CHARS),
        },
        "list" => Action::List {
            prefix: opt(obj, "prefix", string)?.unwrap_or_default(),
            cursor: opt(obj, "cursor", string)?,
        },
        "write" => Action::Write {
            path: path()?,
            content: opt(obj, "content", string).flatten()?,
            expected_version: opt(obj, "expected_version", version)?,
        },
        "edit" => Action::Edit(edit_of(obj)?),
        "grep" => Action::Grep(search_of(obj, MAX_GREP_RESULTS)?),
        "glob" => Action::Glob(search_of(obj, MAX_GLOB_RESULTS)?),
        _ => Action::Delete {
            path: path()?,
            expected_version: opt(obj, "expected_version", version)?,
        },
    })
}

/// The agent's folder inside the shared folder, with a trailing slash.
#[must_use]
pub fn folder_of(agent_id: &str) -> String {
    format!("agents/{agent_id}/")
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| char::from(c).to_digit(16);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(u8::try_from(h * 16 + l).unwrap_or(0));
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn leaves_folder(s: &str) -> bool {
    s.starts_with('/') || s.contains(['\0', '\\']) || s.split('/').any(|p| p == ".." || p == ".")
}

/// Whether `rel` (or any percent-decoding of it) climbs out of the folder it is relative to.
fn escapes(rel: &str) -> bool {
    let mut cur = rel.to_string();
    for _ in 0..4 {
        if leaves_folder(&cur) {
            return true;
        }
        let next = percent_decode(&cur);
        if next == cur {
            return false;
        }
        cur = next;
    }
    true
}

fn path_code(e: PathError) -> &'static str {
    match e {
        PathError::Absolute
        | PathError::DotSegment
        | PathError::Backslash
        | PathError::ControlCharacter => PATH_OUTSIDE,
        _ => "invalid_path",
    }
}

/// Validates `rel` (not escaping, normalised) and returns its canonical form.
fn checked(rel: &str) -> Result<String, &'static str> {
    if escapes(rel) {
        return Err(PATH_OUTSIDE);
    }
    shared_path::normalize(rel).map_err(path_code)
}

/// Whether `rel` names the agent's home folder inside its VM: exactly `~` or starting `~/`.
fn is_home(rel: &str) -> bool {
    rel == "~" || rel.starts_with("~/")
}

/// The stored path of `rel` inside `agent_id`'s folder: `agents/<agent_id>/<rel>`, or the
/// expected-failure code when `rel` is malformed or leaves the folder. A home path (`~` or
/// `~/...`) is never a stored path: it answers [`HOME_CALL_INVALID`], because a valid home
/// call runs on the VM and never reaches object storage.
pub(super) fn scope(agent_id: &str, rel: &str) -> Result<String, &'static str> {
    if agent_id.is_empty() || agent_id.contains(['/', '\\', '\0']) {
        return Err(PATH_OUTSIDE);
    }
    if is_home(rel) {
        return Err(HOME_CALL_INVALID);
    }
    let full = format!("{}{}", folder_of(agent_id), checked(rel)?);
    shared_path::normalize(&full).map_err(|_| "invalid_path")?;
    Ok(full)
}

/// The stored path prefix of a list `prefix`; may be empty or end with `/`.
pub(super) fn scope_prefix(agent_id: &str, prefix: &str) -> Result<String, &'static str> {
    let folder = folder_of(agent_id);
    if prefix.is_empty() {
        return Ok(folder);
    }
    let stem = prefix.strip_suffix('/').unwrap_or(prefix);
    let full = scope(agent_id, stem)?;
    Ok(if prefix.ends_with('/') {
        format!("{full}/")
    } else {
        full
    })
}

/// Like [`scope`] for reads and cursors: a leading `/` addresses the shared root. The flag is
/// true for a shared-root path.
pub(super) fn scope_read(agent_id: &str, path: &str) -> Result<(String, bool), &'static str> {
    match path.strip_prefix('/') {
        Some(rest) => checked(rest).map(|p| (p, true)),
        None => scope(agent_id, path).map(|p| (p, false)),
    }
}

/// Like [`scope_read`] for writes, edits and deletes: a leading `/` addresses the shared root. Through
/// the shared root the tool may reach top-level files and folders and the agent's own folder,
/// but never another agent's folder, the `agents` name itself, or the reserved `uploads/`.
pub(super) fn scope_write(agent_id: &str, path: &str) -> Result<(String, bool), &'static str> {
    let (full, shared) = scope_read(agent_id, path)?;
    if shared {
        let in_uploads = full == "uploads" || full.starts_with(super::attachment::UPLOADS_PREFIX);
        if in_uploads || !may_write(agent_id, &full) {
            return Err(PATH_OUTSIDE);
        }
        // B9: the agent's own folder through the shared root is the relative path, with the
        // agent quota and no shared-files gate.
        if full.starts_with(&folder_of(agent_id)) {
            return Ok((full, false));
        }
    }
    Ok((full, shared))
}

/// Like [`scope_prefix`] for lists: a leading `/` addresses the shared root, and `/` alone
/// lists all of it. The flag is true for a shared-root prefix.
pub(super) fn scope_list(agent_id: &str, prefix: &str) -> Result<(String, bool), &'static str> {
    let Some(rest) = prefix.strip_prefix('/') else {
        return scope_prefix(agent_id, prefix).map(|p| (p, false));
    };
    if rest.is_empty() {
        return Ok((String::new(), true));
    }
    let stem = rest.strip_suffix('/').unwrap_or(rest);
    let slash = if rest.ends_with('/') { "/" } else { "" };
    Ok((format!("{}{slash}", checked(stem)?), true))
}

/// The path a result shows for stored `path`: `/`-prefixed from the shared root when `shared`,
/// otherwise relative to the agent's folder.
pub(super) fn shown(agent_id: &str, shared: bool, path: &str) -> String {
    if shared {
        format!("/{path}")
    } else {
        rel_of(agent_id, path)
    }
}

/// The path of a stored `path` relative to the agent's folder.
pub(super) fn rel_of(agent_id: &str, path: &str) -> String {
    path.strip_prefix(&folder_of(agent_id))
        .unwrap_or(path)
        .to_string()
}
