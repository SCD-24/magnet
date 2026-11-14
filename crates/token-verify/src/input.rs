//! Mapping of a pinned `computer@1:` tool call to a desktop input for the VM daemon's
//! `AgentInput`. The computer runtime and the daemon derive the input the same way, so the
//! daemon can check that an input matches the tool call its action token was minted for.

use std::collections::HashSet;
use std::ops::RangeInclusive;

use serde_json::{Map, Value};

use crate::input_wake::{cancel_wake_args, wake_when_args};

const TOOL_PREFIX: &str = "computer@1:";

/// Smallest `exec` timeout, in seconds.
pub const EXEC_TIMEOUT_MIN_S: i64 = 1;
/// Largest `exec` timeout, in seconds.
pub const EXEC_TIMEOUT_MAX_S: i64 = 600;
/// Fewest packages one `install_packages` call names.
pub const INSTALL_PACKAGES_MIN: usize = 1;
/// Most packages one `install_packages` call names.
pub const INSTALL_PACKAGES_MAX: usize = 10;
/// Fewest characters a `wait_for` text has.
pub const WAIT_TEXT_MIN_CHARS: usize = 1;
/// Most characters a `wait_for` text has.
pub const WAIT_TEXT_MAX_CHARS: usize = 200;
/// Shortest `wait_for` timeout, in seconds.
pub const WAIT_TIMEOUT_MIN_S: i64 = 1;
/// Longest `wait_for` timeout, in seconds.
pub const WAIT_TIMEOUT_MAX_S: i64 = 30;
/// `wait_for` timeout when the call names none, in seconds.
pub const WAIT_TIMEOUT_DEFAULT_S: i64 = 10;
/// Fewest wheel notches of one `scroll`; also its default.
pub const SCROLL_AMOUNT_MIN: i64 = 1;
/// Most wheel notches of one `scroll`.
pub const SCROLL_AMOUNT_MAX: i64 = 20;
/// Longest `set_value` value, in bytes.
pub const SET_VALUE_MAX_BYTES: usize = 4_096;
/// Shortest package name, in bytes: one leading character and at least one more.
const PACKAGE_NAME_MIN: usize = 2;
/// Longest package name, in bytes.
pub(crate) const PACKAGE_NAME_MAX: usize = 63;

/// Most characters of a program name.
pub const PROGRAM_NAME_MAX_CHARS: usize = 32;
/// Fewest characters a `start_program` command has.
pub const PROGRAM_COMMAND_MIN_CHARS: usize = 1;
/// Most characters a `start_program` command has.
pub const PROGRAM_COMMAND_MAX_CHARS: usize = 4_096;
/// Fewest lines of one `program_logs`.
pub const PROGRAM_LOG_LINES_MIN: i64 = 1;
/// Most lines of one `program_logs`.
pub const PROGRAM_LOG_LINES_MAX: i64 = 1_000;
/// Lines of one `program_logs` when the call names none.
pub const PROGRAM_LOG_LINES_DEFAULT: i64 = 200;
/// Fewest minutes of a keep-awake time (`start_program`'s `keep_awake_minutes`,
/// `keep_program_awake`'s `minutes`).
pub const KEEP_AWAKE_MINUTES_MIN: i64 = 1;
/// Most minutes of a keep-awake time the codec accepts: one week. This is only the shape check;
/// the Computer Runtime enforces the deployment's own, tighter limits.
pub const KEEP_AWAKE_MINUTES_CODEC_MAX: i64 = 10_080;
/// The optional keys of `start_program`, besides the required `name` and `command`.
const START_PROGRAM_OPTIONAL_KEYS: [&str; 3] = ["display", "desktop", "keep_awake_minutes"];
/// The only inputs allowed while the user holds control or the desktop is broken or absent. They
/// never touch the display, and an agent must always be able to see and stop its own programs. One
/// definition, because the VM daemon, the Computer Runtime and the Policy Guard must all agree.
pub const CONTROL_FREE_KINDS: [&str; 7] = [
    "list_programs",
    "program_logs",
    "stop_program",
    "keep_program_awake",
    "wake_when",
    "list_wakes",
    "cancel_wake",
];

/// One input action for the VM daemon's `AgentInput`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Input {
    /// `move`, `click`, `scroll`, `type`, `key`, `exec`, `exec_root`, `install`, `ui_tree`, `screenshot`,
    /// `wait_for`, `set_value`, `start_program`, `list_programs`, `program_logs`,
    /// `stop_program`, `keep_program_awake`, `wake_when`, `list_wakes` or `cancel_wake`.
    pub kind: &'static str,
    /// The kind's arguments, as the daemon expects them.
    pub args: Vec<String>,
}

fn text(args: &Value, key: &str) -> Option<String> {
    match args.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) if n.is_i64() || n.is_u64() => Some(n.to_string()),
        _ => None,
    }
}

/// `exec` and `exec_root` need a non-empty string command and an integer timeout within the allowed range.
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

/// A `click` carries `x` and `y` together, both integers, or neither.
fn click_keys(args: &Value) -> Option<&'static [&'static str]> {
    let is_int = |k: &str| args.get(k).and_then(Value::as_i64).is_some();
    match (args.get("x"), args.get("y")) {
        (None, None) => Some(&["button"]),
        (Some(_), Some(_)) if is_int("x") && is_int("y") => Some(&["button", "x", "y"]),
        _ => None,
    }
}

/// An optional argument that is present but not valid.
pub(crate) struct Invalid;

/// Maps a tool's arguments to the daemon's input arguments; `None` when they are invalid.
type ArgsOf = fn(&Value) -> Option<Vec<String>>;

/// `x` and `y` of `args`: `Ok(None)` when both are absent, `Err` unless both are integers.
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

/// The optional integer `key` of `args`: `Ok(None)` when absent, `Err` outside `range`.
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

/// `scroll` is `[direction]` alone, else `[direction, amount]` plus `x y` when given.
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

/// `wait_for` is always `[text, timeout_s, gone]`, with the defaults filled in.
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

/// `set_value` is `[x, y, value]`: integer coordinates and a string of at most
/// [`SET_VALUE_MAX_BYTES`] without NUL.
fn set_value_args(arguments: &Value) -> Option<Vec<String>> {
    let (x, y) = point(arguments).ok()??;
    let value = arguments
        .get("value")?
        .as_str()
        .filter(|v| v.len() <= SET_VALUE_MAX_BYTES && !v.contains('\0'))?;
    (arguments.as_object()?.len() == 3).then(|| vec![x.to_string(), y.to_string(), value.into()])
}

/// Whether `kind` is exactly one of [`CONTROL_FREE_KINDS`]; never a prefix or substring match.
#[must_use]
pub fn is_control_free(kind: &str) -> bool {
    CONTROL_FREE_KINDS.contains(&kind)
}

/// Whether `name` matches `^[a-z0-9][a-z0-9_-]{0,31}$`.
#[must_use]
pub fn program_name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    let alnum = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (1..=PROGRAM_NAME_MAX_CHARS).contains(&bytes.len())
        && bytes.first().is_some_and(alnum)
        && bytes[1..]
            .iter()
            .all(|b| alnum(b) || matches!(b, b'_' | b'-'))
}

/// The valid program `name` of `arguments`.
fn program_name(arguments: &Value) -> Option<&str> {
    arguments
        .get("name")?
        .as_str()
        .filter(|n| program_name_ok(n))
}

/// `start_program` is `[name, command]`: a valid name and a command of
/// [`PROGRAM_COMMAND_MIN_CHARS`] to [`PROGRAM_COMMAND_MAX_CHARS`] characters without NUL. The
/// optional boolean `display` asks for a hidden display of the program's own; `true` appends
/// `"true"` as a third argument, while `false` and an absent key both leave `[name, command]`.
/// The optional boolean `desktop` asks for the real desktop display; `true` appends `"desktop"`
/// instead, and `desktop` together with `display: true` maps to nothing. The optional integer
/// `keep_awake_minutes` must lie in [`KEEP_AWAKE_MINUTES_MIN`] to
/// [`KEEP_AWAKE_MINUTES_CODEC_MAX`] and never changes the arguments.
fn start_program_args(arguments: &Value) -> Option<Vec<String>> {
    let name = program_name(arguments)?;
    let command = arguments.get("command")?.as_str().filter(|c| {
        (PROGRAM_COMMAND_MIN_CHARS..=PROGRAM_COMMAND_MAX_CHARS).contains(&c.chars().count())
            && !c.contains('\0')
    })?;
    let obj = arguments.as_object()?;
    let (display, desktop) = start_flags(obj)?;
    optional_int(
        arguments,
        "keep_awake_minutes",
        KEEP_AWAKE_MINUTES_MIN..=KEEP_AWAKE_MINUTES_CODEC_MAX,
    )
    .ok()?;
    let optional = START_PROGRAM_OPTIONAL_KEYS
        .iter()
        .filter(|k| obj.contains_key(**k))
        .count();
    (obj.len() == 2 + optional).then(|| {
        let mut args = vec![name.to_owned(), command.to_owned()];
        if display {
            args.push(display.to_string());
        } else if desktop {
            args.push("desktop".to_owned());
        }
        args
    })
}

/// The `display` and `desktop` flags of `start_program`, `false` when absent; `None` when either
/// is not a boolean or both are `true`.
fn start_flags(obj: &Map<String, Value>) -> Option<(bool, bool)> {
    let flag = |key: &str| match obj.get(key) {
        None => Some(false),
        Some(v) => v.as_bool(),
    };
    let (display, desktop) = (flag("display")?, flag("desktop")?);
    (!(display && desktop)).then_some((display, desktop))
}

/// `program_logs` is always `[name, tail_lines]`, with the default filled in.
fn program_logs_args(arguments: &Value) -> Option<Vec<String>> {
    let name = program_name(arguments)?;
    let lines = optional_int(
        arguments,
        "tail_lines",
        PROGRAM_LOG_LINES_MIN..=PROGRAM_LOG_LINES_MAX,
    )
    .ok()?;
    let keys = 1 + usize::from(lines.is_some());
    (arguments.as_object()?.len() == keys).then(|| {
        vec![
            name.to_owned(),
            lines.unwrap_or(PROGRAM_LOG_LINES_DEFAULT).to_string(),
        ]
    })
}

/// `stop_program` is `[name]`.
fn stop_program_args(arguments: &Value) -> Option<Vec<String>> {
    let name = program_name(arguments)?;
    (arguments.as_object()?.len() == 1).then(|| vec![name.to_owned()])
}

/// `keep_program_awake` is `[name, minutes]`: a valid name and an integer of
/// [`KEEP_AWAKE_MINUTES_MIN`] to [`KEEP_AWAKE_MINUTES_CODEC_MAX`] minutes, both required.
fn keep_program_awake_args(arguments: &Value) -> Option<Vec<String>> {
    let name = program_name(arguments)?;
    let minutes = arguments
        .get("minutes")?
        .as_i64()
        .filter(|m| (KEEP_AWAKE_MINUTES_MIN..=KEEP_AWAKE_MINUTES_CODEC_MAX).contains(m))?;
    (arguments.as_object()?.len() == 2).then(|| vec![name.to_owned(), minutes.to_string()])
}

/// The input kind and argument mapping of a tool whose arguments are more than a fixed key
/// list; `None` for any other tool.
fn shaped(name: &str) -> Option<(&'static str, ArgsOf)> {
    match name {
        "install_packages" => Some(("install", install_args)),
        "scroll" => Some(("scroll", scroll_args)),
        "wait_for" => Some(("wait_for", wait_for_args)),
        "set_value" => Some(("set_value", set_value_args)),
        "start_program" => Some(("start_program", start_program_args)),
        "program_logs" => Some(("program_logs", program_logs_args)),
        "stop_program" => Some(("stop_program", stop_program_args)),
        "keep_program_awake" => Some(("keep_program_awake", keep_program_awake_args)),
        "wake_when" => Some(("wake_when", wake_when_args)),
        "cancel_wake" => Some(("cancel_wake", cancel_wake_args)),
        _ => None,
    }
}

/// `packages` in `install_packages` is an array of 1 to 10 unique names, each matching
/// `^[a-z0-9][a-z0-9+.-]{1,62}$`; the names come back in order.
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

/// Whether `name` matches `^[a-z0-9][a-z0-9+.-]{1,62}$`.
fn package_name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    let alnum = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (PACKAGE_NAME_MIN..=PACKAGE_NAME_MAX).contains(&bytes.len())
        && bytes.first().is_some_and(alnum)
        && bytes[1..]
            .iter()
            .all(|b| alnum(b) || matches!(b, b'+' | b'.' | b'-'))
}

/// Maps a pinned tool reference and its arguments to a desktop input. `None` for anything this
/// runtime cannot perform; the daemon validates the values again before touching the host.
#[must_use]
pub fn input_of(tool_ref: &str, arguments: &Value) -> Option<Input> {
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
        "exec" => ("exec", &["command", "timeout_s"]),
        "exec_root" => ("exec_root", &["command", "timeout_s"]),
        "ui_tree" => ("ui_tree", &[]),
        "screenshot" => ("screenshot", &[]),
        "list_programs" => ("list_programs", &[]),
        "list_wakes" => ("list_wakes", &[]),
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
