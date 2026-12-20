use serde_json::{Map, Value};

use super::search::{DEFAULT_RESULTS, MAX_GLOB_RESULTS, MAX_GREP_RESULTS};
use super::{PinnedRef, MAX_READ_CHARS, PATH_OUTSIDE, TOOL_PREFIX};
use crate::shared_path::{self, PathError};

pub(crate) const HOME_CALL_INVALID: &str = "invalid_home_call";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Read {
        path: String,
        offset: usize,
        max_chars: usize,
    },
    View {
        pin: PinnedRef,
        offset: usize,
        max_chars: usize,
    },
    List {
        prefix: String,
        cursor: Option<String>,
    },
    Write {
        path: String,
        content: String,
        expected_version: Option<i32>,
    },
    Delete {
        path: String,
        expected_version: Option<i32>,
    },
    Move {
        from: String,
        to: String,
        expected_version: Option<i32>,
    },
    DeleteFolder {
        path: String,
    },
    Edit(Edit),
    Grep(Search),
    Glob(Search),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Search {
    pub path: String,
    pub pattern: String,
    pub ignore_case: bool,
    pub max_results: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edit {
    pub path: String,
    pub old_string: String,
    pub new_string: String,
    pub expected_version: Option<i32>,
}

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
        "move" => &["from", "to", "expected_version"],
        "delete_folder" => &["path"],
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
        "move" => {
            let expected_version = match opt(obj, "expected_version", version)? {
                Some(0) => return None,
                other => other,
            };
            Action::Move {
                from: opt(obj, "from", string).flatten()?,
                to: opt(obj, "to", string).flatten()?,
                expected_version,
            }
        }
        "delete_folder" => Action::DeleteFolder { path: path()? },
        _ => Action::Delete {
            path: path()?,
            expected_version: opt(obj, "expected_version", version)?,
        },
    })
}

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

fn checked(rel: &str) -> Result<String, &'static str> {
    if escapes(rel) {
        return Err(PATH_OUTSIDE);
    }
    shared_path::normalize(rel).map_err(path_code)
}

fn is_home(rel: &str) -> bool {
    rel == "~" || rel.starts_with("~/")
}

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

pub(super) fn scope_read(agent_id: &str, path: &str) -> Result<(String, bool), &'static str> {
    match path.strip_prefix('/') {
        Some(rest) => checked(rest).map(|p| (p, true)),
        None => scope(agent_id, path).map(|p| (p, false)),
    }
}

pub(super) fn scope_write(agent_id: &str, path: &str) -> Result<(String, bool), &'static str> {
    let (full, shared) = scope_read(agent_id, path)?;
    if shared {
        if full == "uploads" || full.starts_with(super::attachment::UPLOADS_PREFIX) {
            return Err(PATH_OUTSIDE);
        }
        if full.starts_with(&folder_of(agent_id)) {
            return Ok((full, false));
        }
    }
    Ok((full, shared))
}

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

pub(super) fn shown(agent_id: &str, shared: bool, path: &str) -> String {
    if shared {
        format!("/{path}")
    } else {
        rel_of(agent_id, path)
    }
}

pub(super) fn rel_of(agent_id: &str, path: &str) -> String {
    path.strip_prefix(&folder_of(agent_id))
        .unwrap_or(path)
        .to_string()
}
