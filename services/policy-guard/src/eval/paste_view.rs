//! A `files@1:view` of the user's own pasted text adds no `web` label to its task's taint floor.
//!
//! Only when every fact holds: the call is exactly `files@1:view`; the task was started by the
//! user (`requested_by` `user`, hop 0, delegation depth 0, no routine, not a sub-agent's child);
//! its starting event, read from the database, is a `message.received` with trust `user` from the
//! `web-app`; that event's `attachments` hold a `source` `paste` reference whose path, version and
//! sha256 equal the call's; and the stored file at that path has that version and sha256 and a
//! `text/plain` content type. A failed or empty lookup, or any other mismatch, keeps the labels.
//! Only the `web` label of this view is dropped: the task's floor is only ever added to, so
//! taint the task already carries, or that the worker sent, is never removed.

use serde_json::Value;

use super::taint::{FILES_VIEW_TOOL_REF, TAINT_LABEL_WEB};
use crate::store::{PasteViewRow, PastedFileRow, TaskPrincipal};

/// `requested_by` of a task the user started.
const REQUESTED_BY_USER: &str = "user";
/// Event type of a message the user sent.
const EVENT_MESSAGE_RECEIVED: &str = "message.received";
/// Trust of an event the user wrote.
const TRUST_USER: &str = "user";
/// Source service of a message sent from the web app.
const SOURCE_WEB_APP: &str = "web-app";
/// `source` of a pasted-text attachment reference.
const PASTE_SOURCE: &str = "paste";
/// The content type, without parameters, of a stored text file.
const PLAIN_TEXT_TYPE: &str = "text/plain";
/// Keys of a pin, in the call's arguments and in an attachment reference alike.
const KEY_PATH: &str = "path";
const KEY_VERSION: &str = "version";
const KEY_SHA256: &str = "sha256";
/// Key of an attachment reference's source.
const KEY_SOURCE: &str = "source";

/// The call an ALLOW is recorded for, with the task facts the Guard loaded itself.
pub struct ViewCall<'a> {
    /// The call's tool ref.
    pub tool_ref: &'a str,
    /// The call's canonical arguments.
    pub args: &'a Value,
    /// The task, as the Guard resolved it.
    pub tp: &'a TaskPrincipal,
    /// Whether the task is a sub-agent's child (its starting event is chosen by a worker).
    pub is_sub: bool,
}

/// The file a view pins, read as the Computer Runtime parses it.
struct Pin<'a> {
    path: &'a str,
    version: i32,
    sha256: &'a str,
}

/// The pin of the call's arguments: `version` a non-negative integer that fits an `i32`.
fn pin_of(args: &Value) -> Option<Pin<'_>> {
    let version = args.get(KEY_VERSION)?.as_u64()?;
    Some(Pin {
        path: args.get(KEY_PATH)?.as_str()?,
        version: i32::try_from(version).ok()?,
        sha256: args.get(KEY_SHA256)?.as_str()?,
    })
}

/// Whether the user started the task directly: no hop, delegation, routine or sub-agent.
fn user_started(call: &ViewCall<'_>) -> bool {
    let tp = call.tp;
    tp.requested_by.as_deref() == Some(REQUESTED_BY_USER)
        && tp.hop == 0
        && tp.delegation_depth == 0
        && tp.routine_id.is_none()
        && !call.is_sub
}

/// The pinned path to look up when this ALLOW could be a view of the user's own paste: a
/// `files@1:view` with labels to write, a well-formed pin and a task the user started.
#[must_use]
pub fn paste_lookup_path<'a>(call: &ViewCall<'a>, labels: &[String]) -> Option<&'a str> {
    let candidate =
        !labels.is_empty() && call.tool_ref == FILES_VIEW_TOOL_REF && user_started(call);
    candidate
        .then(|| pin_of(call.args))
        .flatten()
        .map(|p| p.path)
}

/// Whether `entry` is a paste reference that pins exactly `pin`, compared as the Computer Runtime
/// compares a reference (its `version` read as an `i32`).
fn is_paste_ref(entry: &Value, pin: &Pin<'_>) -> bool {
    let version = entry.get(KEY_VERSION).and_then(Value::as_i64);
    entry.get(KEY_SOURCE).and_then(Value::as_str) == Some(PASTE_SOURCE)
        && entry.get(KEY_PATH).and_then(Value::as_str) == Some(pin.path)
        && version.and_then(|v| i32::try_from(v).ok()) == Some(pin.version)
        && entry.get(KEY_SHA256).and_then(Value::as_str) == Some(pin.sha256)
}

/// Whether the stored row still is the pinned version and declared plain text.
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

/// Whether `row` shows the user's own web-app message pasting exactly `pin` as plain text.
fn is_own_paste(row: &PasteViewRow, pin: &Pin<'_>) -> bool {
    let from_user = row.event_type == EVENT_MESSAGE_RECEIVED
        && row.trust == TRUST_USER
        && row.source == SOURCE_WEB_APP;
    let refs = row.attachments.as_array().map_or(&[][..], Vec::as_slice);
    from_user
        && refs.iter().any(|r| is_paste_ref(r, pin))
        && row.file.as_ref().is_some_and(|f| is_pinned_text(f, pin))
}

/// `labels` less the `web` label when the call is a view of the user's own paste as `lookup`
/// shows it; `labels` unchanged on a failed or empty lookup and on any mismatch.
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
