use serde_json::Value;

use crate::input::{optional_int, program_name_ok};

pub(crate) const WAKE_NOTE_MAX_CHARS: usize = 500;
pub(crate) const WAKE_TIMEOUT_MINUTES_MIN: i64 = 1;
pub(crate) const WAKE_TIMEOUT_MINUTES_CODEC_MAX: i64 = 1_440;
pub(crate) const WAKE_ID_MAX_CHARS: usize = 64;
const WAKE_TEXT_MIN_CHARS: usize = 1;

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

const AGENT_ID_CHARS: usize = 26;

fn agent_id_ok(id: &str) -> bool {
    id.len() == AGENT_ID_CHARS
        && id.bytes().all(|b| {
            b.is_ascii_digit()
                || (b.is_ascii_uppercase() && !matches!(b, b'I' | b'L' | b'O' | b'U'))
        })
}

fn agent_id_arg(arguments: &Value) -> Result<Option<&str>, ()> {
    match arguments.get("agent_id") {
        None => Ok(None),
        Some(v) => v.as_str().filter(|id| agent_id_ok(id)).map(Some).ok_or(()),
    }
}

pub(crate) fn list_wakes_args(arguments: &Value) -> Option<Vec<String>> {
    let named = agent_id_arg(arguments).ok()?;
    let keys = usize::from(named.is_some());
    (arguments.as_object()?.len() == keys).then(|| named.map(str::to_owned).into_iter().collect())
}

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
