//! Mapping of a `files@1:` call on a `~/` path to a home input for the VM daemon's `AgentInput`.
//! Such a call reads or changes a file in the agent's home folder inside its VM. Every argument
//! is a string, an absent optional is the empty string, and `path` and `prefix` lose their `~/`.

use std::ops::RangeInclusive;

use serde_json::{Map, Value};

use crate::input::{optional_int, Input, Invalid};

/// The inputs that read or change a file in the agent's home folder inside its VM. None of them
/// needs the desktop or a display.
pub const HOME_FILE_KINDS: [&str; 7] = [
    "home_read",
    "home_list",
    "home_grep",
    "home_glob",
    "home_write",
    "home_edit",
    "home_delete",
];

/// The home inputs that only read, and so stay allowed while the user holds control.
const HOME_READ_KINDS: [&str; 4] = ["home_read", "home_list", "home_grep", "home_glob"];

/// The prefix that sends a files path to the VM home.
const HOME_PREFIX: &str = "~/";
/// Longest home path after its `~/`, in bytes.
pub(crate) const HOME_PATH_MAX_BYTES: usize = 1_024;
/// Smallest `read` offset, in characters.
pub(crate) const HOME_READ_OFFSET_MIN: i64 = 0;
/// Fewest characters one `read` returns.
pub(crate) const HOME_READ_MAX_CHARS_MIN: i64 = 1;
/// Most characters one `read` returns.
pub(crate) const HOME_READ_MAX_CHARS_MAX: i64 = 24_000;
/// Fewest matches one `grep` returns.
pub(crate) const HOME_GREP_RESULTS_MIN: i64 = 1;
/// Most matches one `grep` returns.
pub(crate) const HOME_GREP_RESULTS_MAX: i64 = 100;
/// Fewest paths one `glob` returns.
pub(crate) const HOME_GLOB_RESULTS_MIN: i64 = 1;
/// Most paths one `glob` returns.
pub(crate) const HOME_GLOB_RESULTS_MAX: i64 = 200;
/// Longest `write` content, in bytes: 256 KiB.
pub(crate) const HOME_WRITE_MAX_BYTES: usize = 256 * 1_024;
/// Length of an `expected_sha256`, in lowercase hex digits.
const SHA256_HEX_LEN: usize = 64;
/// The only `expected_version` a home `write` takes: the file must not exist yet.
const MUST_NOT_EXIST_VERSION: i64 = 0;

/// Maps a home path and the call's arguments to the daemon's input arguments.
type HomeArgsOf = fn(&str, &Value) -> Option<Vec<String>>;

/// A home action: its input kind, the keys it allows (its path key first) and its mapping.
type HomeAction = (&'static str, &'static [&'static str], HomeArgsOf);

const READ_KEYS: &[&str] = &["path", "offset", "max_chars"];
const LIST_KEYS: &[&str] = &["prefix", "cursor"];
const GREP_KEYS: &[&str] = &["path", "pattern", "ignore_case", "max_results"];
const GLOB_KEYS: &[&str] = &["path", "pattern", "max_results"];
const WRITE_KEYS: &[&str] = &["path", "content", "expected_sha256", "expected_version"];
const EDIT_KEYS: &[&str] = &[
    "path",
    "edits",
    "old_string",
    "new_string",
    "expected_sha256",
];
const DELETE_KEYS: &[&str] = &["path", "expected_sha256"];

/// Whether `kind` is exactly one of [`HOME_FILE_KINDS`]; never a prefix or substring match.
#[must_use]
pub fn is_home_file(kind: &str) -> bool {
    HOME_FILE_KINDS.contains(&kind)
}

/// Whether `kind` is a home input that only reads: `home_read`, `home_list`, `home_grep` or
/// `home_glob`.
#[must_use]
pub fn is_home_read(kind: &str) -> bool {
    HOME_READ_KINDS.contains(&kind)
}

/// The input kind, allowed keys and argument mapping of a files action that can reach the VM
/// home; `None` for `view` and any other action.
fn home_action(action: &str) -> Option<HomeAction> {
    match action {
        "read" => Some(("home_read", READ_KEYS, read_args)),
        "list" => Some(("home_list", LIST_KEYS, list_args)),
        "grep" => Some(("home_grep", GREP_KEYS, grep_args)),
        "glob" => Some(("home_glob", GLOB_KEYS, glob_args)),
        "write" => Some(("home_write", WRITE_KEYS, write_args)),
        "edit" => Some(("home_edit", EDIT_KEYS, edit_args)),
        "delete" => Some(("home_delete", DELETE_KEYS, delete_args)),
        _ => None,
    }
}

/// Maps a `files@1` action and its arguments to a home input. `Some` only for read, list, grep,
/// glob, write, edit and delete whose path (list: prefix) starts with `~/` and whose arguments
/// are valid; `None` for every other call, including any `~/` call with invalid arguments.
pub(crate) fn home_input_of(action: &str, arguments: &Value) -> Option<Input> {
    let (kind, allowed, args_of) = home_action(action)?;
    let obj = arguments.as_object()?;
    let path = home_path(obj.get(*allowed.first()?)?.as_str()?)?;
    if !only_keys(obj, allowed) {
        return None;
    }
    args_of(path, arguments).map(|args| Input { kind, args })
}

/// The part of `path` after `~/`: non-empty, at most [`HOME_PATH_MAX_BYTES`], without NUL,
/// backslash or a `..` segment. `None` for a path that does not start with `~/`.
pub(crate) fn home_path(path: &str) -> Option<&str> {
    let rest = path.strip_prefix(HOME_PREFIX)?;
    let ok = !rest.is_empty()
        && rest.len() <= HOME_PATH_MAX_BYTES
        && !rest.contains(['\0', '\\'])
        && !rest.split('/').any(|segment| segment == "..");
    ok.then_some(rest)
}

/// Whether every key of `obj` is one of `allowed`.
fn only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> bool {
    obj.keys().all(|k| allowed.contains(&k.as_str()))
}

/// The optional integer `key` within `range`, as a string; empty when absent.
fn int_arg(arguments: &Value, key: &str, range: RangeInclusive<i64>) -> Result<String, Invalid> {
    Ok(optional_int(arguments, key, range)?.map_or_else(String::new, |n| n.to_string()))
}

/// The optional string `key`; empty when absent.
fn str_arg(arguments: &Value, key: &str) -> Result<String, Invalid> {
    match arguments.get(key) {
        None => Ok(String::new()),
        Some(v) => v.as_str().map(str::to_owned).ok_or(Invalid),
    }
}

/// The optional boolean `key`, as `"true"` or `"false"`; empty when absent.
fn bool_arg(arguments: &Value, key: &str) -> Result<String, Invalid> {
    match arguments.get(key) {
        None => Ok(String::new()),
        Some(v) => v.as_bool().map(|b| b.to_string()).ok_or(Invalid),
    }
}

/// The optional `expected_sha256`: [`SHA256_HEX_LEN`] lowercase hex digits; empty when absent.
fn sha_arg(arguments: &Value) -> Result<String, Invalid> {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    match arguments.get("expected_sha256") {
        None => Ok(String::new()),
        Some(v) => v
            .as_str()
            .filter(|s| s.len() == SHA256_HEX_LEN && s.bytes().all(hex))
            .map(str::to_owned)
            .ok_or(Invalid),
    }
}

/// `home_read` is `[path, offset, max_chars]`.
fn read_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let offset = int_arg(arguments, "offset", HOME_READ_OFFSET_MIN..=i64::MAX).ok()?;
    let max_chars = int_arg(
        arguments,
        "max_chars",
        HOME_READ_MAX_CHARS_MIN..=HOME_READ_MAX_CHARS_MAX,
    )
    .ok()?;
    Some(vec![path.to_owned(), offset, max_chars])
}

/// `home_list` is `[prefix, cursor]`.
fn list_args(prefix: &str, arguments: &Value) -> Option<Vec<String>> {
    let cursor = str_arg(arguments, "cursor").ok()?;
    Some(vec![prefix.to_owned(), cursor])
}

/// `home_grep` is `[path, pattern, ignore_case, max_results]`; the pattern is required.
fn grep_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let pattern = arguments.get("pattern")?.as_str()?;
    let ignore_case = bool_arg(arguments, "ignore_case").ok()?;
    let max_results = int_arg(
        arguments,
        "max_results",
        HOME_GREP_RESULTS_MIN..=HOME_GREP_RESULTS_MAX,
    )
    .ok()?;
    Some(vec![
        path.to_owned(),
        pattern.to_owned(),
        ignore_case,
        max_results,
    ])
}

/// `home_glob` is `[path, pattern, max_results]`; the pattern is required.
fn glob_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let pattern = arguments.get("pattern")?.as_str()?;
    let max_results = int_arg(
        arguments,
        "max_results",
        HOME_GLOB_RESULTS_MIN..=HOME_GLOB_RESULTS_MAX,
    )
    .ok()?;
    Some(vec![path.to_owned(), pattern.to_owned(), max_results])
}

/// `home_write` is `[path, content, expected_sha256, must_not_exist]`: content of at most
/// [`HOME_WRITE_MAX_BYTES`]; `expected_version` 0 maps to `must_not_exist` `"1"`, and any other
/// `expected_version` is refused.
fn write_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let content = arguments
        .get("content")?
        .as_str()
        .filter(|c| c.len() <= HOME_WRITE_MAX_BYTES)?;
    let sha = sha_arg(arguments).ok()?;
    let must_not_exist = match arguments.get("expected_version") {
        None => "",
        Some(v) if v.as_i64() == Some(MUST_NOT_EXIST_VERSION) => "1",
        Some(_) => return None,
    };
    Some(vec![
        path.to_owned(),
        content.to_owned(),
        sha,
        must_not_exist.to_owned(),
    ])
}

/// `home_edit` is `[path, edits_json, expected_sha256]`: exactly one of `edits` or
/// `old_string` with `new_string`; a single edit becomes a one-element `edits_json`.
fn edit_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let edits = match (arguments.get("edits"), single_edit(arguments).ok()?) {
        (Some(edits), None) => edits_list(edits)?,
        (None, Some(edit)) => vec![edit],
        _ => return None,
    };
    let sha = sha_arg(arguments).ok()?;
    Some(vec![path.to_owned(), Value::Array(edits).to_string(), sha])
}

/// The `old_string`/`new_string` pair as one edit: `Ok(None)` when both are absent, `Err` when
/// only one is given or either is not a string.
fn single_edit(arguments: &Value) -> Result<Option<Value>, Invalid> {
    match (arguments.get("old_string"), arguments.get("new_string")) {
        (None, None) => Ok(None),
        (Some(old), Some(new)) => match (old.as_str(), new.as_str()) {
            (Some(old), Some(new)) => Ok(Some(edit_of(old, new))),
            _ => Err(Invalid),
        },
        _ => Err(Invalid),
    }
}

/// A non-empty `edits` array whose items are exactly `{old_string, new_string}` strings.
fn edits_list(edits: &Value) -> Option<Vec<Value>> {
    let items = edits.as_array().filter(|items| !items.is_empty())?;
    items
        .iter()
        .map(|item| {
            let obj = item.as_object().filter(|o| o.len() == 2)?;
            Some(edit_of(
                obj.get("old_string")?.as_str()?,
                obj.get("new_string")?.as_str()?,
            ))
        })
        .collect()
}

/// One edit as the daemon reads it from `edits_json`.
fn edit_of(old: &str, new: &str) -> Value {
    let mut edit = Map::new();
    edit.insert("old_string".to_owned(), Value::from(old));
    edit.insert("new_string".to_owned(), Value::from(new));
    Value::Object(edit)
}

/// `home_delete` is `[path, expected_sha256]`.
fn delete_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let sha = sha_arg(arguments).ok()?;
    Some(vec![path.to_owned(), sha])
}
