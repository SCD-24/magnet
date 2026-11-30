//! Argument mapping of the wake actions: `wake_when`, `list_wakes` and `cancel_wake`.

use serde_json::Value;

use crate::input::{optional_int, program_name_ok};

/// Most characters of a `wake_when` note.
pub(crate) const WAKE_NOTE_MAX_CHARS: usize = 500;
/// Fewest minutes of a `wake_when` timeout.
pub(crate) const WAKE_TIMEOUT_MINUTES_MIN: i64 = 1;
/// Most minutes of a `wake_when` timeout the codec accepts.
pub(crate) const WAKE_TIMEOUT_MINUTES_CODEC_MAX: i64 = 1_440;
/// Most characters of a `cancel_wake` id.
pub(crate) const WAKE_ID_MAX_CHARS: usize = 64;
/// Fewest characters of a `wake_when` note and of a `cancel_wake` id.
const WAKE_TEXT_MIN_CHARS: usize = 1;

/// `wake_when` is always `[note, timeout_minutes, program]`: a note of [`WAKE_TEXT_MIN_CHARS`] to
/// [`WAKE_NOTE_MAX_CHARS`] characters, required; an optional integer timeout of
/// [`WAKE_TIMEOUT_MINUTES_MIN`] to [`WAKE_TIMEOUT_MINUTES_CODEC_MAX`] minutes; and an optional
/// valid program name. An absent optional maps to an empty string, which neither can be, and no
/// default is filled in: the platform owns the default timeout and its own tighter limit.
pub(crate) fn wake_when_args(arguments: &Value) -> Option<Vec<String>> {
    let obj = arguments.as_object()?;
    let note = obj
        .get("note")?
        .as_str()
        .filter(|n| (WAKE_TEXT_MIN_CHARS..=WAKE_NOTE_MAX_CHARS).contains(&n.chars().count()))?;
    let timeout = optional_int(
        arguments,
        "timeout_minutes",
        WAKE_TIMEOUT_MINUTES_MIN..=WAKE_TIMEOUT_MINUTES_CODEC_MAX,
    )
    .ok()?;
    let program = match obj.get("program") {
        None => None,
        Some(v) => Some(v.as_str().filter(|p| program_name_ok(p))?),
    };
    let keys = 1 + usize::from(timeout.is_some()) + usize::from(program.is_some());
    (obj.len() == keys).then(|| {
        let timeout = timeout.map_or_else(String::new, |t| t.to_string());
        vec![
            note.to_owned(),
            timeout,
            program.unwrap_or_default().to_owned(),
        ]
    })
}

/// Characters of an agent ULID.
const AGENT_ID_CHARS: usize = 26;

/// Whether `id` is a canonical ULID: 26 characters of Crockford base32, upper case.
fn agent_id_ok(id: &str) -> bool {
    id.len() == AGENT_ID_CHARS
        && id.bytes().all(|b| {
            b.is_ascii_digit()
                || (b.is_ascii_uppercase() && !matches!(b, b'I' | b'L' | b'O' | b'U'))
        })
}

/// The optional `agent_id` of `arguments`: `Ok(None)` when absent, `Ok(Some(id))` for a ULID,
/// `Err` for anything else (a non-string, a malformed id).
fn agent_id_arg(arguments: &Value) -> Result<Option<&str>, ()> {
    match arguments.get("agent_id") {
        None => Ok(None),
        Some(v) => v.as_str().filter(|id| agent_id_ok(id)).map(Some).ok_or(()),
    }
}

/// `list_wakes` is `[]` for the caller's own wakes, or `[agent_id]`: the ULID of another agent
/// whose pending wakes to list. The Policy Guard decides whether the caller may name it; the
/// mapping only checks the shape.
pub(crate) fn list_wakes_args(arguments: &Value) -> Option<Vec<String>> {
    let named = agent_id_arg(arguments).ok()?;
    let keys = usize::from(named.is_some());
    (arguments.as_object()?.len() == keys).then(|| named.map(str::to_owned).into_iter().collect())
}

/// `cancel_wake` is `[wake_id]` or `[wake_id, agent_id]`: [`WAKE_TEXT_MIN_CHARS`] to
/// [`WAKE_ID_MAX_CHARS`] ASCII letters and digits, the alphabet of the ULIDs the platform gives
/// wakes, and optionally the ULID of the agent that owns the wake when it is not the caller's.
pub(crate) fn cancel_wake_args(arguments: &Value) -> Option<Vec<String>> {
    let id = arguments.get("wake_id")?.as_str().filter(|id| {
        (WAKE_TEXT_MIN_CHARS..=WAKE_ID_MAX_CHARS).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_alphanumeric())
    })?;
    let named = agent_id_arg(arguments).ok()?;
    let keys = 1 + usize::from(named.is_some());
    (arguments.as_object()?.len() == keys).then(|| {
        let mut args = vec![id.to_owned()];
        args.extend(named.map(str::to_owned));
        args
    })
}
