//! Mapping of `read_page`: a web page opened in the desktop browser and read back as a window of
//! its text. The scheme and host of the URL are the daemon's to check; this only fixes the shape.

use serde_json::Value;

use crate::input::optional_int;

/// Fewest characters one `read_page` returns.
pub const READ_PAGE_MAX_CHARS_MIN: i64 = 1;
/// Most characters one `read_page` returns.
pub const READ_PAGE_MAX_CHARS_MAX: i64 = 8_000;
/// Characters one `read_page` returns when the call names no count.
pub const READ_PAGE_MAX_CHARS_DEFAULT: i64 = 6_000;
/// First character a `read_page` returns when the call names none.
pub const READ_PAGE_OFFSET_DEFAULT: i64 = 0;

/// Every key a `read_page` call may carry.
const READ_PAGE_KEYS: [&str; 4] = ["url", "offset", "max_chars", "use_login"];

/// `read_page` is always `[url, offset, max_chars, use_login]`, with the defaults filled in: `url`
/// a string, `offset` a non-negative integer, `max_chars` an integer in
/// [`READ_PAGE_MAX_CHARS_MIN`] to [`READ_PAGE_MAX_CHARS_MAX`] and `use_login` `"true"` or `"false"`.
pub(crate) fn read_page_args(arguments: &Value) -> Option<Vec<String>> {
    let obj = arguments.as_object()?;
    if !obj.keys().all(|k| READ_PAGE_KEYS.contains(&k.as_str())) {
        return None;
    }
    let url = obj.get("url")?.as_str()?;
    let offset = optional_int(arguments, "offset", READ_PAGE_OFFSET_DEFAULT..=i64::MAX)
        .ok()?
        .unwrap_or(READ_PAGE_OFFSET_DEFAULT);
    let max_chars = optional_int(
        arguments,
        "max_chars",
        READ_PAGE_MAX_CHARS_MIN..=READ_PAGE_MAX_CHARS_MAX,
    )
    .ok()?
    .unwrap_or(READ_PAGE_MAX_CHARS_DEFAULT);
    let use_login = match obj.get("use_login") {
        None => false,
        Some(v) => v.as_bool()?,
    };
    Some(vec![
        url.to_owned(),
        offset.to_string(),
        max_chars.to_string(),
        use_login.to_string(),
    ])
}

#[cfg(test)]
#[path = "input_page_tests.rs"]
mod tests;
