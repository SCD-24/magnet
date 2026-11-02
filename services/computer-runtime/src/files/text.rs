//! Which stored objects a model can read as text.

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
