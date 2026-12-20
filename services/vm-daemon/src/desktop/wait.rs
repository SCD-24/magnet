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

pub(super) const POLL_INTERVAL: Duration = Duration::from_millis(250);
pub(super) const FIND_TIMEOUT: Duration = Duration::from_secs(5);
const _: () = assert!(MODE_MAX_BYTES > WAIT_TEXT_MAX_CHARS * 4);
const BOUNDS_LEN: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct WaitFor {
    pub text: String,
    pub timeout: Duration,
    pub gone: bool,
}

enum Seen {
    Present(Value),
    Absent,
    Unknown,
}

fn malformed() -> DesktopError {
    DesktopError::InvalidArgument("malformed input arguments".into())
}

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
