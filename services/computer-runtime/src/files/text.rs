//! Which stored objects a model can read as text, and the result of reading one.

use serde_json::{json, Value};

use super::fail::Fail;
use crate::shared::SharedFile;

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

/// The result of a text read of `file` showing `path`: the window of at most `max_chars`
/// characters from `offset`, or `not_text` when `bytes` are not text.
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
    let window: String = text.chars().skip(start).take(max_chars).collect();
    let end = start + window.chars().count();
    Ok(json!({
        "path": path,
        "version": file.version,
        "content_type": file.content_type,
        "text": window,
        "offset": start,
        "next_offset": (end < total).then_some(end),
        "total_chars": total,
    }))
}
