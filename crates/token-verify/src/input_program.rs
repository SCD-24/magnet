use serde_json::{Map, Value};

use crate::input::{
    optional_int, KEEP_AWAKE_MINUTES_CODEC_MAX, KEEP_AWAKE_MINUTES_MIN, PROGRAM_COMMAND_MAX_CHARS,
    PROGRAM_COMMAND_MIN_CHARS, PROGRAM_LOG_LINES_DEFAULT, PROGRAM_LOG_LINES_MAX,
    PROGRAM_LOG_LINES_MIN, PROGRAM_NAME_MAX_CHARS,
};

const START_PROGRAM_OPTIONAL_KEYS: [&str; 3] = ["display", "desktop", "keep_awake_minutes"];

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
pub(crate) fn start_program_args(arguments: &Value) -> Option<Vec<String>> {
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
pub(crate) fn program_logs_args(arguments: &Value) -> Option<Vec<String>> {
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
pub(crate) fn stop_program_args(arguments: &Value) -> Option<Vec<String>> {
    let name = program_name(arguments)?;
    (arguments.as_object()?.len() == 1).then(|| vec![name.to_owned()])
}

/// `keep_program_awake` is `[name, minutes]`: a valid name and an integer of
/// [`KEEP_AWAKE_MINUTES_MIN`] to [`KEEP_AWAKE_MINUTES_CODEC_MAX`] minutes, both required.
pub(crate) fn keep_program_awake_args(arguments: &Value) -> Option<Vec<String>> {
    let name = program_name(arguments)?;
    let minutes = arguments
        .get("minutes")?
        .as_i64()
        .filter(|m| (KEEP_AWAKE_MINUTES_MIN..=KEEP_AWAKE_MINUTES_CODEC_MAX).contains(m))?;
    (arguments.as_object()?.len() == 2).then(|| vec![name.to_owned(), minutes.to_string()])
}
