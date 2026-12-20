use serde_json::{json, Value};

use super::fail::Fail;
use crate::shared::SharedFile;

const MAX_RESULT_UNITS: usize = 24_000;

fn markup_units(c: char) -> usize {
    match c {
        '&' | '[' => "&amp;".len(),
        '<' | '>' => "&lt;".len(),
        _ => c.len_utf16(),
    }
}

fn text_units(c: char) -> usize {
    match c {
        '"' | '\\' | '\u{8}' | '\t' | '\n' | '\u{c}' | '\r' => 2,
        '\0'..='\u{1f}' => "\\u0000".len(),
        _ => markup_units(c),
    }
}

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
    let mut result = empty_result(path, file, start, total);
    let envelope: usize = result.to_string().chars().map(markup_units).sum();
    let budget = MAX_RESULT_UNITS.saturating_sub(envelope);
    let window = fitting(text.chars().skip(start).take(max_chars), budget);
    let end = start + window.chars().count();
    result["text"] = window.into();
    result["next_offset"] = json!((end < total).then_some(end));
    Ok(result)
}
