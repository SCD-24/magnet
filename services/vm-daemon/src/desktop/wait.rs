//! `wait_for`: polls the accessibility tree of the active frame and the window titles until a
//! text appears (or, with `gone`, disappears), or the timeout passes. Read-only.

use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::Instant;

use super::capture::{capped, MODE_MAX_BYTES};
use super::input::{InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use token_verify::input::{
    WAIT_TEXT_MAX_CHARS, WAIT_TEXT_MIN_CHARS, WAIT_TIMEOUT_MAX_S, WAIT_TIMEOUT_MIN_S,
};

/// Pause between two looks at the tree.
pub(super) const POLL_INTERVAL: Duration = Duration::from_millis(250);
/// Wall-clock limit of one `find` helper run.
pub(super) const FIND_TIMEOUT: Duration = Duration::from_secs(5);
const _: () = assert!(MODE_MAX_BYTES > WAIT_TEXT_MAX_CHARS * 4);
/// Length of a screen-coordinates box: x, y, width, height.
const BOUNDS_LEN: usize = 4;

/// A validated `wait_for`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct WaitFor {
    /// The text a node name, value or window title must contain.
    pub text: String,
    /// How long to keep looking.
    pub timeout: Duration,
    /// Wait for the text to disappear instead.
    pub gone: bool,
}

/// What one look at the tree saw.
enum Seen {
    /// A node or window matches; its description.
    Present(Value),
    /// Nothing matches.
    Absent,
    /// The accessibility tree could not be read.
    Unknown,
}

fn malformed() -> DesktopError {
    DesktopError::InvalidArgument("malformed input arguments".into())
}

/// Validates `[text, timeout_s, gone]` again, never trusting the token.
pub(super) fn parse(args: &[String]) -> Result<WaitFor, DesktopError> {
    let [text, timeout, gone] = args else {
        return Err(malformed());
    };
    let chars = text.chars().count();
    if !(WAIT_TEXT_MIN_CHARS..=WAIT_TEXT_MAX_CHARS).contains(&chars) || text.contains('\0') {
        return Err(malformed());
    }
    let secs = Some(timeout.as_str())
        .filter(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()))
        .and_then(|t| t.parse::<i64>().ok())
        .filter(|t| (WAIT_TIMEOUT_MIN_S..=WAIT_TIMEOUT_MAX_S).contains(t))
        .and_then(|t| u64::try_from(t).ok())
        .ok_or_else(malformed)?;
    let gone = match gone.as_str() {
        "true" => true,
        "false" => false,
        _ => return Err(malformed()),
    };
    Ok(WaitFor {
        text: text.clone(),
        timeout: Duration::from_secs(secs),
        gone,
    })
}

/// The match the `find` helper printed, keeping only its known fields, capped.
fn seen_of(v: &Value) -> Seen {
    let Some(m) = v["match"].as_object() else {
        return if v.get("error").is_some() {
            Seen::Unknown
        } else {
            Seen::Absent
        };
    };
    let bounds: Vec<i64> = m["bounds"]
        .as_array()
        .map(|b| b.iter().filter_map(Value::as_i64).collect())
        .filter(|b: &Vec<i64>| b.len() == BOUNDS_LEN)
        .unwrap_or_else(|| vec![0; BOUNDS_LEN]);
    Seen::Present(json!({"role": capped(&m["role"]), "name": capped(&m["name"]), "bounds": bounds}))
}

/// The `wait_for` result: `found` is whether the awaited condition held (the text present, or
/// absent with `gone`), `waited_ms` the time spent, and `match` the last node seen to match.
fn result(found: bool, waited: Duration, seen: Seen) -> InputOutput {
    let waited_ms = u64::try_from(waited.as_millis()).unwrap_or(u64::MAX);
    let mut out = json!({"found": found, "waited_ms": waited_ms});
    if let Seen::Present(m) = seen {
        out["match"] = m;
    }
    InputOutput {
        result: out.to_string().into_bytes(),
        content_type: CONTENT_TYPE_JSON,
    }
}

impl DesktopManager {
    /// Looks every [`POLL_INTERVAL`] until the condition of `w` holds or its timeout passes; a
    /// timeout is a normal result. A helper that fails ends the wait with its error.
    pub(super) async fn wait_for(
        &self,
        target: (&str, i32),
        w: &WaitFor,
    ) -> Result<InputOutput, DesktopError> {
        let start = Instant::now();
        loop {
            let v = self
                .helper_json(target, "find", &[&w.text], FIND_TIMEOUT)
                .await?;
            let seen = seen_of(&v);
            let found = match seen {
                Seen::Present(_) => !w.gone,
                Seen::Absent => w.gone,
                Seen::Unknown => false,
            };
            let waited = start.elapsed();
            if found || waited >= w.timeout {
                return Ok(result(found, waited, seen));
            }
            let left = w.timeout.saturating_sub(waited);
            tokio::time::sleep(POLL_INTERVAL.min(left)).await;
        }
    }
}
