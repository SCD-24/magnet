use std::collections::HashSet;
use std::ops::RangeInclusive;

use serde_json::Value;

use crate::input_exec::exec_args;
use crate::input_home::home_input_of;
use crate::input_job::run_job_args;
use crate::input_page::read_page_args;
use crate::input_program::{
    keep_program_awake_args, program_logs_args, start_program_args, stop_program_args,
};
use crate::input_wake::{cancel_wake_args, list_wakes_args, wake_when_args};

pub use crate::input_exec::EXEC_NET_REGISTRIES;
pub use crate::input_home::{is_home_file, is_home_read, HOME_FILE_KINDS};
pub use crate::input_job::{
    RUN_JOB_MINUTES_CODEC_MAX, RUN_JOB_MINUTES_DEFAULT, RUN_JOB_MINUTES_MIN,
};
pub use crate::input_program::program_name_ok;

const TOOL_PREFIX: &str = "computer@1:";
const FILES_TOOL_PREFIX: &str = "files@1:";

pub const EXEC_TIMEOUT_MIN_S: i64 = 1;
pub const EXEC_TIMEOUT_MAX_S: i64 = 600;
pub const INSTALL_PACKAGES_MIN: usize = 1;
pub const INSTALL_PACKAGES_MAX: usize = 10;
pub const WAIT_TEXT_MIN_CHARS: usize = 1;
pub const WAIT_TEXT_MAX_CHARS: usize = 200;
pub const WAIT_TIMEOUT_MIN_S: i64 = 1;
pub const WAIT_TIMEOUT_MAX_S: i64 = 30;
pub const WAIT_TIMEOUT_DEFAULT_S: i64 = 10;
pub const SCROLL_AMOUNT_MIN: i64 = 1;
pub const SCROLL_AMOUNT_MAX: i64 = 20;
pub const SET_VALUE_MAX_BYTES: usize = 4_096;
const PACKAGE_NAME_MIN: usize = 2;
pub(crate) const PACKAGE_NAME_MAX: usize = 63;

pub const PROGRAM_NAME_MAX_CHARS: usize = 32;
pub const PROGRAM_COMMAND_MIN_CHARS: usize = 1;
pub const PROGRAM_COMMAND_MAX_CHARS: usize = 4_096;
pub const PROGRAM_LOG_LINES_MIN: i64 = 1;
pub const PROGRAM_LOG_LINES_MAX: i64 = 1_000;
pub const PROGRAM_LOG_LINES_DEFAULT: i64 = 200;
pub const KEEP_AWAKE_MINUTES_MIN: i64 = 1;
pub const KEEP_AWAKE_MINUTES_CODEC_MAX: i64 = 10_080;
pub const CONTROL_FREE_KINDS: [&str; 7] = [
    "list_programs",
    "program_logs",
    "stop_program",
    "keep_program_awake",
    "wake_when",
    "list_wakes",
    "cancel_wake",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Input {
    pub kind: &'static str,
    pub args: Vec<String>,
}

fn text(args: &Value, key: &str) -> Option<String> {
    match args.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) if n.is_i64() || n.is_u64() => Some(n.to_string()),
        _ => None,
    }
}

fn exec_args_valid(args: &Value) -> bool {
    let command_ok = args
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|c| !c.is_empty());
    let timeout_ok = args
        .get("timeout_s")
        .and_then(Value::as_i64)
        .is_some_and(|t| (EXEC_TIMEOUT_MIN_S..=EXEC_TIMEOUT_MAX_S).contains(&t));
    command_ok && timeout_ok
}

fn click_keys(args: &Value) -> Option<&'static [&'static str]> {
    let is_int = |k: &str| args.get(k).and_then(Value::as_i64).is_some();
    match (args.get("x"), args.get("y")) {
        (None, None) => Some(&["button"]),
        (Some(_), Some(_)) if is_int("x") && is_int("y") => Some(&["button", "x", "y"]),
        _ => None,
    }
}

pub(crate) struct Invalid;

type ArgsOf = fn(&Value) -> Option<Vec<String>>;

fn point(args: &Value) -> Result<Option<(i64, i64)>, Invalid> {
    match (args.get("x"), args.get("y")) {
        (None, None) => Ok(None),
        (Some(x), Some(y)) => match (x.as_i64(), y.as_i64()) {
            (Some(x), Some(y)) => Ok(Some((x, y))),
            _ => Err(Invalid),
        },
        _ => Err(Invalid),
    }
}

pub(crate) fn optional_int(
    args: &Value,
    key: &str,
    range: RangeInclusive<i64>,
) -> Result<Option<i64>, Invalid> {
    match args.get(key) {
        None => Ok(None),
        Some(v) => v
            .as_i64()
            .filter(|n| range.contains(n))
            .map(Some)
            .ok_or(Invalid),
    }
}

fn scroll_args(arguments: &Value) -> Option<Vec<String>> {
    let direction = text(arguments, "direction")?;
    let amount = optional_int(arguments, "amount", SCROLL_AMOUNT_MIN..=SCROLL_AMOUNT_MAX).ok()?;
    let at = point(arguments).ok()?;
    let keys = 1 + usize::from(amount.is_some()) + if at.is_some() { 2 } else { 0 };
    if arguments.as_object()?.len() != keys {
        return None;
    }
    let mut args = vec![direction];
    if amount.is_some() || at.is_some() {
        args.push(amount.unwrap_or(SCROLL_AMOUNT_MIN).to_string());
    }
    if let Some((x, y)) = at {
        args.extend([x.to_string(), y.to_string()]);
    }
    Some(args)
}

fn wait_for_args(arguments: &Value) -> Option<Vec<String>> {
    let obj = arguments.as_object()?;
    let text = obj
        .get("text")?
        .as_str()
        .filter(|t| (WAIT_TEXT_MIN_CHARS..=WAIT_TEXT_MAX_CHARS).contains(&t.chars().count()))?;
    let timeout = optional_int(
        arguments,
        "timeout_s",
        WAIT_TIMEOUT_MIN_S..=WAIT_TIMEOUT_MAX_S,
    )
    .ok()?;
    let gone = match obj.get("gone") {
        None => false,
        Some(v) => v.as_bool()?,
    };
    let keys = 1 + usize::from(timeout.is_some()) + usize::from(obj.contains_key("gone"));
    (obj.len() == keys).then(|| {
        let timeout = timeout.unwrap_or(WAIT_TIMEOUT_DEFAULT_S);
        vec![text.to_owned(), timeout.to_string(), gone.to_string()]
    })
}

fn set_value_args(arguments: &Value) -> Option<Vec<String>> {
    let (x, y) = point(arguments).ok()??;
    let value = arguments
        .get("value")?
        .as_str()
        .filter(|v| v.len() <= SET_VALUE_MAX_BYTES && !v.contains('\0'))?;
    (arguments.as_object()?.len() == 3).then(|| vec![x.to_string(), y.to_string(), value.into()])
}

#[must_use]
pub fn is_control_free(kind: &str) -> bool {
    CONTROL_FREE_KINDS.contains(&kind)
}

fn shaped(name: &str) -> Option<(&'static str, ArgsOf)> {
    match name {
        "exec" => Some(("exec", exec_args)),
        "install_packages" => Some(("install", install_args)),
        "scroll" => Some(("scroll", scroll_args)),
        "wait_for" => Some(("wait_for", wait_for_args)),
        "set_value" => Some(("set_value", set_value_args)),
        "start_program" => Some(("start_program", start_program_args)),
        "program_logs" => Some(("program_logs", program_logs_args)),
        "stop_program" => Some(("stop_program", stop_program_args)),
        "keep_program_awake" => Some(("keep_program_awake", keep_program_awake_args)),
        "wake_when" => Some(("wake_when", wake_when_args)),
        "list_wakes" => Some(("list_wakes", list_wakes_args)),
        "cancel_wake" => Some(("cancel_wake", cancel_wake_args)),
        "run_job" => Some(("run_job", run_job_args)),
        "read_page" => Some(("read_page", read_page_args)),
        _ => None,
    }
}

fn install_args(arguments: &Value) -> Option<Vec<String>> {
    if arguments.as_object()?.len() != 1 {
        return None;
    }
    let names = arguments.get("packages")?.as_array()?;
    if !(INSTALL_PACKAGES_MIN..=INSTALL_PACKAGES_MAX).contains(&names.len()) {
        return None;
    }
    let packages = names
        .iter()
        .map(|v| v.as_str().filter(|s| package_name_ok(s)).map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    let unique: HashSet<&str> = packages.iter().map(String::as_str).collect();
    (unique.len() == packages.len()).then_some(packages)
}

fn package_name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    let alnum = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (PACKAGE_NAME_MIN..=PACKAGE_NAME_MAX).contains(&bytes.len())
        && bytes.first().is_some_and(alnum)
        && bytes[1..]
            .iter()
            .all(|b| alnum(b) || matches!(b, b'+' | b'.' | b'-'))
}

#[must_use]
pub fn input_of(tool_ref: &str, arguments: &Value) -> Option<Input> {
    if let Some(action) = tool_ref.strip_prefix(FILES_TOOL_PREFIX) {
        return home_input_of(action, arguments);
    }
    let name = tool_ref.strip_prefix(TOOL_PREFIX)?;
    let obj = arguments.as_object()?;
    if let Some((kind, args_of)) = shaped(name) {
        return args_of(arguments).map(|args| Input { kind, args });
    }
    let (kind, keys): (&'static str, &[&str]) = match name {
        "move" => ("move", &["x", "y"]),
        "click" => ("click", click_keys(arguments)?),
        "type" => ("type", &["text"]),
        "key" => ("key", &["combo"]),
        "exec_root" => ("exec_root", &["command", "timeout_s"]),
        "ui_tree" => ("ui_tree", &[]),
        "screenshot" => ("screenshot", &[]),
        "list_programs" => ("list_programs", &[]),
        _ => return None,
    };
    if obj.len() != keys.len() {
        return None;
    }
    if matches!(kind, "exec" | "exec_root") && !exec_args_valid(arguments) {
        return None;
    }
    let args = keys
        .iter()
        .map(|k| text(arguments, k))
        .collect::<Option<Vec<_>>>()?;
    Some(Input { kind, args })
}
