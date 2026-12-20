use serde_json::Value;

use crate::input::optional_int;

pub const READ_PAGE_MAX_CHARS_MIN: i64 = 1;
pub const READ_PAGE_MAX_CHARS_MAX: i64 = 8_000;
pub const READ_PAGE_MAX_CHARS_DEFAULT: i64 = 6_000;
pub const READ_PAGE_OFFSET_DEFAULT: i64 = 0;

const READ_PAGE_KEYS: [&str; 4] = ["url", "offset", "max_chars", "use_login"];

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
