use serde_json::Value;

use super::taint::{FILES_VIEW_TOOL_REF, TAINT_LABEL_WEB};
use crate::store::{PasteViewRow, PastedFileRow, TaskPrincipal};

const REQUESTED_BY_USER: &str = "user";
const EVENT_MESSAGE_RECEIVED: &str = "message.received";
const TRUST_USER: &str = "user";
const SOURCE_WEB_APP: &str = "web-app";
const PASTE_SOURCE: &str = "paste";
const PLAIN_TEXT_TYPE: &str = "text/plain";
const KEY_PATH: &str = "path";
const KEY_VERSION: &str = "version";
const KEY_SHA256: &str = "sha256";
const KEY_SOURCE: &str = "source";

pub struct ViewCall<'a> {
    pub tool_ref: &'a str,
    pub args: &'a Value,
    pub tp: &'a TaskPrincipal,
    pub is_sub: bool,
}

struct Pin<'a> {
    path: &'a str,
    version: i32,
    sha256: &'a str,
}

fn pin_of(args: &Value) -> Option<Pin<'_>> {
    let version = args.get(KEY_VERSION)?.as_u64()?;
    Some(Pin {
        path: args.get(KEY_PATH)?.as_str()?,
        version: i32::try_from(version).ok()?,
        sha256: args.get(KEY_SHA256)?.as_str()?,
    })
}

fn user_started(call: &ViewCall<'_>) -> bool {
    let tp = call.tp;
    tp.requested_by.as_deref() == Some(REQUESTED_BY_USER)
        && tp.hop == 0
        && tp.delegation_depth == 0
        && tp.routine_id.is_none()
        && !call.is_sub
}

#[must_use]
pub fn paste_lookup_path<'a>(call: &ViewCall<'a>, labels: &[String]) -> Option<&'a str> {
    let candidate =
        !labels.is_empty() && call.tool_ref == FILES_VIEW_TOOL_REF && user_started(call);
    candidate
        .then(|| pin_of(call.args))
        .flatten()
        .map(|p| p.path)
}

fn is_paste_ref(entry: &Value, pin: &Pin<'_>) -> bool {
    let version = entry.get(KEY_VERSION).and_then(Value::as_i64);
    entry.get(KEY_SOURCE).and_then(Value::as_str) == Some(PASTE_SOURCE)
        && entry.get(KEY_PATH).and_then(Value::as_str) == Some(pin.path)
        && version.and_then(|v| i32::try_from(v).ok()) == Some(pin.version)
        && entry.get(KEY_SHA256).and_then(Value::as_str) == Some(pin.sha256)
}

fn is_pinned_text(file: &PastedFileRow, pin: &Pin<'_>) -> bool {
    let base = file
        .content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim();
    file.version == pin.version
        && file.sha256 == pin.sha256
        && base.eq_ignore_ascii_case(PLAIN_TEXT_TYPE)
}

fn is_own_paste(row: &PasteViewRow, pin: &Pin<'_>) -> bool {
    let from_user = row.event_type == EVENT_MESSAGE_RECEIVED
        && row.trust == TRUST_USER
        && row.source == SOURCE_WEB_APP;
    let refs = row.attachments.as_array().map_or(&[][..], Vec::as_slice);
    from_user
        && refs.iter().any(|r| is_paste_ref(r, pin))
        && row.file.as_ref().is_some_and(|f| is_pinned_text(f, pin))
}

#[must_use]
pub fn labels_after_paste_view<E>(
    labels: Vec<String>,
    call: &ViewCall<'_>,
    lookup: Result<Option<PasteViewRow>, E>,
) -> Vec<String> {
    let Ok(Some(row)) = lookup else {
        return labels;
    };
    let own = paste_lookup_path(call, &labels).is_some()
        && pin_of(call.args).is_some_and(|pin| is_own_paste(&row, &pin));
    if !own {
        return labels;
    }
    labels
        .into_iter()
        .filter(|l| l != TAINT_LABEL_WEB)
        .collect()
}

#[cfg(test)]
#[path = "paste_view_tests.rs"]
mod tests;
