//! Which stored objects a model can read as text, and the result of reading one.

use serde_json::{json, Value};

use super::fail::Fail;
use crate::shared::SharedFile;

/// Most of one read result the Agent Worker shows a model: UTF-16 units of its JSON once escaped
/// as markup (the worker's `MAX_COMPUTER_TEXT_CHARS`). The worker cuts the rest, so a page ends
/// before it; otherwise `next_offset` would skip the cut text.
const MAX_RESULT_UNITS: usize = 24_000;

/// What `c` of a result's JSON takes once the worker escapes it as markup; never less than that.
/// Every `[` counts as the escaped one that opens a platform marker.
fn markup_units(c: char) -> usize {
    match c {
        '&' | '[' => "&amp;".len(),
        '<' | '>' => "&lt;".len(),
        _ => c.len_utf16(),
    }
}

/// [`markup_units`] of `c` as written inside a JSON string.
fn text_units(c: char) -> usize {
    match c {
        '"' | '\\' | '\u{8}' | '\t' | '\n' | '\u{c}' | '\r' => 2,
        '\0'..='\u{1f}' => "\\u0000".len(),
        _ => markup_units(c),
    }
}

/// The longest start of `chars` that takes at most `budget` units, but at least its first
/// character, so paging always advances.
fn fitting(chars: impl Iterator<Item = char>, budget: usize) -> String {
    let mut used = 0;
    chars
        .enumerate()
        .take_while(|&(i, c)| {
            used += text_units(c);
            i == 0 || used <= budget
        })
        .map(|(_, c)| c)
        .collect()
}

/// Content types a model can read as text without sniffing.
fn text_like(content_type: &str) -> bool {
    let base = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    base.starts_with("text/")
        || base.ends_with("+json")
        || base.ends_with("+xml")
        || matches!(
            base.as_str(),
            "application/json"
                | "application/xml"
                | "application/yaml"
                | "application/x-yaml"
                | "application/x-ndjson"
                | "application/javascript"
                | "application/toml"
        )
}

/// The text of `bytes` when they are text: valid UTF-8 and, unless the content type says text,
/// free of NUL bytes and not a media type.
pub(super) fn text_of(content_type: &str, bytes: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(bytes).ok()?;
    let lower = content_type.to_ascii_lowercase();
    let media = ["image/", "audio/", "video/", "font/"]
        .iter()
        .any(|p| lower.starts_with(p));
    if text_like(content_type) || (!media && !text.contains('\0')) {
        Some(text)
    } else {
        None
    }
}

/// A text result without its text, its `next_offset` at the widest.
fn empty_result(path: &str, file: &SharedFile, offset: usize, total: usize) -> Value {
    json!({
        "path": path,
        "version": file.version,
        "content_type": file.content_type,
        "text": "",
        "offset": offset,
        "next_offset": usize::MAX,
        "total_chars": total,
    })
}

/// The result of a text read of `file` showing `path`: the window of at most `max_chars`
/// characters from `offset`, shorter when the result would pass [`MAX_RESULT_UNITS`], or
/// `not_text` when `bytes` are not text.
pub(super) fn text_result(
    path: &str,
    file: &SharedFile,
    bytes: Vec<u8>,
    offset: usize,
    max_chars: usize,
) -> Result<Value, Fail> {
    let text = text_of(&file.content_type, bytes).ok_or("not_text")?;
    let total = text.chars().count();
    let start = offset.min(total);
    // Measured with no text and the widest `next_offset`; the rest of the budget is the text's.
    let mut result = empty_result(path, file, start, total);
    let envelope: usize = result.to_string().chars().map(markup_units).sum();
    let budget = MAX_RESULT_UNITS.saturating_sub(envelope);
    let window = fitting(text.chars().skip(start).take(max_chars), budget);
    let end = start + window.chars().count();
    result["text"] = window.into();
    result["next_offset"] = json!((end < total).then_some(end));
    Ok(result)
}
