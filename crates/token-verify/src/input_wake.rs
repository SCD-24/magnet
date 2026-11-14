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

/// `cancel_wake` is `[wake_id]`: [`WAKE_TEXT_MIN_CHARS`] to [`WAKE_ID_MAX_CHARS`] ASCII letters and
/// digits, the alphabet of the ULIDs the platform gives wakes.
pub(crate) fn cancel_wake_args(arguments: &Value) -> Option<Vec<String>> {
    let id = arguments.get("wake_id")?.as_str().filter(|id| {
        (WAKE_TEXT_MIN_CHARS..=WAKE_ID_MAX_CHARS).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_alphanumeric())
    })?;
    (arguments.as_object()?.len() == 1).then(|| vec![id.to_owned()])
}
