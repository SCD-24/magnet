use std::ops::RangeInclusive;

use serde_json::{Map, Value};

use crate::input::{optional_int, Input, Invalid};

pub const HOME_FILE_KINDS: [&str; 7] = [
    "home_read",
    "home_list",
    "home_grep",
    "home_glob",
    "home_write",
    "home_edit",
    "home_delete",
];

const HOME_READ_KINDS: [&str; 4] = ["home_read", "home_list", "home_grep", "home_glob"];

const HOME_PREFIX: &str = "~/";
pub(crate) const HOME_PATH_MAX_BYTES: usize = 1_024;
pub(crate) const HOME_READ_OFFSET_MIN: i64 = 0;
pub(crate) const HOME_READ_MAX_CHARS_MIN: i64 = 1;
pub(crate) const HOME_READ_MAX_CHARS_MAX: i64 = 24_000;
pub(crate) const HOME_GREP_RESULTS_MIN: i64 = 1;
pub(crate) const HOME_GREP_RESULTS_MAX: i64 = 100;
pub(crate) const HOME_GLOB_RESULTS_MIN: i64 = 1;
pub(crate) const HOME_GLOB_RESULTS_MAX: i64 = 200;
pub(crate) const HOME_WRITE_MAX_BYTES: usize = 256 * 1_024;
const SHA256_HEX_LEN: usize = 64;
const MUST_NOT_EXIST_VERSION: i64 = 0;

type HomeArgsOf = fn(&str, &Value) -> Option<Vec<String>>;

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

#[must_use]
pub fn is_home_file(kind: &str) -> bool {
    HOME_FILE_KINDS.contains(&kind)
}

#[must_use]
pub fn is_home_read(kind: &str) -> bool {
    HOME_READ_KINDS.contains(&kind)
}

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

pub(crate) fn home_input_of(action: &str, arguments: &Value) -> Option<Input> {
    let (kind, allowed, args_of) = home_action(action)?;
    let obj = arguments.as_object()?;
    let path = home_path(obj.get(*allowed.first()?)?.as_str()?)?;
    if !only_keys(obj, allowed) {
        return None;
    }
    args_of(path, arguments).map(|args| Input { kind, args })
}

pub(crate) fn home_path(path: &str) -> Option<&str> {
    let rest = path.strip_prefix(HOME_PREFIX)?;
    let ok = !rest.is_empty()
        && rest.len() <= HOME_PATH_MAX_BYTES
        && !rest.contains(['\0', '\\'])
        && !rest.split('/').any(|segment| segment == "..");
    ok.then_some(rest)
}

fn only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> bool {
    obj.keys().all(|k| allowed.contains(&k.as_str()))
}

fn int_arg(arguments: &Value, key: &str, range: RangeInclusive<i64>) -> Result<String, Invalid> {
    Ok(optional_int(arguments, key, range)?.map_or_else(String::new, |n| n.to_string()))
}

fn str_arg(arguments: &Value, key: &str) -> Result<String, Invalid> {
    match arguments.get(key) {
        None => Ok(String::new()),
        Some(v) => v.as_str().map(str::to_owned).ok_or(Invalid),
    }
}

fn bool_arg(arguments: &Value, key: &str) -> Result<String, Invalid> {
    match arguments.get(key) {
        None => Ok(String::new()),
        Some(v) => v.as_bool().map(|b| b.to_string()).ok_or(Invalid),
    }
}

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

fn list_args(prefix: &str, arguments: &Value) -> Option<Vec<String>> {
    let cursor = str_arg(arguments, "cursor").ok()?;
    Some(vec![prefix.to_owned(), cursor])
}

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

fn edit_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let edits = match (arguments.get("edits"), single_edit(arguments).ok()?) {
        (Some(edits), None) => edits_list(edits)?,
        (None, Some(edit)) => vec![edit],
        _ => return None,
    };
    let sha = sha_arg(arguments).ok()?;
    Some(vec![path.to_owned(), Value::Array(edits).to_string(), sha])
}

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

fn edit_of(old: &str, new: &str) -> Value {
    let mut edit = Map::new();
    edit.insert("old_string".to_owned(), Value::from(old));
    edit.insert("new_string".to_owned(), Value::from(new));
    Value::Object(edit)
}

fn delete_args(path: &str, arguments: &Value) -> Option<Vec<String>> {
    let sha = sha_arg(arguments).ok()?;
    Some(vec![path.to_owned(), sha])
}
