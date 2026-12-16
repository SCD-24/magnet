//! Plain-text rendering of the `ui_tree` helper's records. The helper only collects: it prints
//! one JSON object holding flat records of the visible accessibility nodes. This module orders
//! them (page content before browser chrome), formats one line per element, adds the visible
//! static text and fits everything into [`OUTPUT_MAX_CHARS`], so the worker's text cap never
//! cuts the output mid-structure. The output is untrusted page content, and secrets in it are
//! redacted: password-field values are never shown and token-like strings are replaced.

use std::fmt::Write as _;

use serde_json::Value;

use crate::ui_redact::{is_secret_role, redact_capped, REDACTED};

/// Largest rendered output, in bytes. Below the worker's 24000-character cap on computer text.
pub const OUTPUT_MAX_CHARS: usize = 5_800;
/// Longest element value kept, in characters.
const VALUE_MAX_CHARS: usize = 120;
/// Longest role, name or window title kept, in characters.
const NAME_MAX_CHARS: usize = 200;
/// Longest line of the `Text:` section, in characters.
const TEXT_LINE_MAX_CHARS: usize = 300;
/// Marks a value or name cut to its limit.
const ELLIPSIS: &str = "...";
/// Heading of the static-text section.
const TEXT_HEADING: &str = "Text:";
/// Length of a screen-coordinates box: x, y, width, height.
const BOUNDS_LEN: usize = 4;

/// One visible accessibility node.
struct Record {
    role: String,
    name: String,
    value: Option<String>,
    states: Vec<String>,
    bounds: [i64; BOUNDS_LEN],
    /// Static text, listed in the `Text:` section instead of as an element.
    text: bool,
    /// Inside the browser's document subtree rather than its chrome.
    page: bool,
}

/// What the helper printed.
struct Collected {
    focused_title: Option<String>,
    error: Option<String>,
    records: Vec<Record>,
    /// Records the helper left out to fit its own node and byte budgets.
    dropped: usize,
}

/// Renders the helper's JSON output as the model-facing text; `Err` when it is not that JSON.
pub fn render(raw: &[u8]) -> Result<String, String> {
    let value: Value = serde_json::from_slice(raw).map_err(|e| e.to_string())?;
    Ok(format_tree(&parse(&value)))
}

fn parse(v: &Value) -> Collected {
    let records = v["records"].as_array().map_or(&[][..], Vec::as_slice);
    let focused = v["focused_window"].as_u64();
    let title = v["windows"].as_array().and_then(|ws| {
        ws.iter()
            .find(|w| focused.is_some() && w["id"].as_u64() == focused)
            .and_then(|w| w["name"].as_str())
    });
    Collected {
        focused_title: title
            .map(|t| clean(t, NAME_MAX_CHARS))
            .filter(|t| !t.is_empty()),
        error: v["accessibility_error"]
            .as_str()
            .map(|e| clean(e, NAME_MAX_CHARS)),
        records: records.iter().filter_map(record_of).collect(),
        dropped: v["dropped"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .unwrap_or(0),
    }
}

/// The `[left, top, width, height]` of a record, or `None` when absent or malformed.
fn bounds_of(v: &Value) -> Option<[i64; BOUNDS_LEN]> {
    let b = v["bounds"].as_array()?;
    if b.len() != BOUNDS_LEN {
        return None;
    }
    let mut bounds = [0; BOUNDS_LEN];
    for (slot, n) in bounds.iter_mut().zip(b) {
        *slot = n.as_i64()?;
    }
    Some(bounds)
}

/// The cleaned `(name, value)` of a record; text lines get the longer cap and carry no value.
fn name_and_value(v: &Value, text: bool) -> (String, Option<String>) {
    let (name_max, value_max) = if text {
        (TEXT_LINE_MAX_CHARS, TEXT_LINE_MAX_CHARS)
    } else {
        (NAME_MAX_CHARS, VALUE_MAX_CHARS)
    };
    let name = clean(v["name"].as_str().unwrap_or(""), name_max);
    let value = v["value"]
        .as_str()
        .map(|s| clean(s, value_max))
        .filter(|s| !s.is_empty());
    (name, value)
}

fn record_of(v: &Value) -> Option<Record> {
    let bounds = bounds_of(v)?;
    let text = v["text"].as_bool().unwrap_or(false);
    let role = clean(v["role"].as_str()?, NAME_MAX_CHARS);
    let (name, mut value) = name_and_value(v, text);
    if is_secret_role(&role) {
        // Whatever the helper sent, a password is never shown; only that the field is filled.
        value = value.map(|_| REDACTED.to_string());
    }
    if text && name.is_empty() {
        return None;
    }
    Some(Record {
        role,
        name,
        value,
        states: states_of(&v["states"]),
        bounds,
        text,
        page: v["page"].as_bool().unwrap_or(false),
    })
}

fn states_of(v: &Value) -> Vec<String> {
    let all = v.as_array().map_or(&[][..], Vec::as_slice);
    all.iter()
        .filter_map(Value::as_str)
        .map(|s| clean(s, NAME_MAX_CHARS))
        .collect()
}

/// One line of text: control characters (newlines included) become spaces, so page text cannot
/// break a line, and quotes become apostrophes, so it cannot close a quoted name; over-long text
/// is cut to `max` chars. Token-like strings are redacted before the cut, so a cut cannot leave
/// half of one. Text far longer than `max` is cut before redaction (see [`redact_capped`]), which
/// bounds the time redaction takes.
fn clean(s: &str, max: usize) -> String {
    let flat: String = s
        .chars()
        .map(|c| match c {
            '"' => '\'',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let (flat, input_cut) = redact_capped(flat.trim(), max);
    if !input_cut && flat.chars().count() <= max {
        return flat;
    }
    let kept: String = flat.chars().take(max).collect();
    format!("{kept}{ELLIPSIS}")
}

fn element_line(index: usize, rec: &Record) -> String {
    let mut line = format!("[{index}] {} \"{}\"", rec.role, rec.name);
    if let Some(value) = &rec.value {
        let _ = write!(line, " = {value}");
    }
    if !rec.states.is_empty() {
        let _ = write!(line, " {{{}}}", rec.states.join(","));
    }
    let [left, top, width, height] = rec.bounds;
    let _ = write!(line, " @{left},{top},{width},{height}");
    line
}

fn header(c: &Collected) -> String {
    let mut h = String::from("UI tree");
    if let Some(t) = &c.focused_title {
        let _ = write!(h, ", focused window \"{t}\"");
    }
    h.push_str("; [n] role \"name\" = value {states} @x,y,w,h in screen pixels");
    if let Some(e) = &c.error {
        let _ = write!(h, " (accessibility error: {e})");
    }
    h
}

fn trailer(dropped: usize) -> String {
    format!("(truncated: {dropped} more elements)")
}

/// How many of `lines` fit `budget` bytes, each costing its length plus a newline.
fn fit(lines: &[String], budget: usize) -> usize {
    let mut used = 0;
    lines
        .iter()
        .take_while(|l| {
            used += l.len() + 1;
            used <= budget
        })
        .count()
}

fn append(out: &mut String, lines: &[String]) {
    for l in lines {
        out.push('\n');
        out.push_str(l);
    }
}

/// The numbered element lines (page content first) and the text lines (page content first).
fn split_lines(c: &Collected) -> (Vec<String>, Vec<String>) {
    let (mut text, mut elements): (Vec<&Record>, Vec<&Record>) =
        c.records.iter().partition(|r| r.text);
    elements.sort_by_key(|r| !r.page);
    text.sort_by_key(|r| !r.page);
    let lines = (1..)
        .zip(&elements)
        .map(|(n, r)| element_line(n, r))
        .collect();
    (lines, text.iter().map(|r| r.name.clone()).collect())
}

/// Header, elements (page content first) and text lines fitted to the output cap minus
/// `reserve`; also the number of records left out.
fn layout(c: &Collected, reserve: usize) -> (String, usize) {
    let mut out = header(c);
    let (lines, texts) = split_lines(c);
    let budget = OUTPUT_MAX_CHARS.saturating_sub(reserve + out.len());
    let shown = fit(&lines, budget);
    append(&mut out, &lines[..shown]);
    let used: usize = lines[..shown].iter().map(|l| l.len() + 1).sum();
    let room = budget - used;
    let heading_room = room.saturating_sub(TEXT_HEADING.len() + 1);
    let fits = if shown == lines.len() {
        fit(&texts, heading_room)
    } else {
        0
    };
    if fits > 0 {
        append(&mut out, &[TEXT_HEADING.to_string()]);
        append(&mut out, &texts[..fits]);
    }
    (out, c.dropped + lines.len() - shown + texts.len() - fits)
}

fn format_tree(c: &Collected) -> String {
    let reserve = trailer(c.dropped + c.records.len()).len() + 1;
    let (mut out, mut dropped) = layout(c, if c.dropped > 0 { reserve } else { 0 });
    if dropped > 0 && c.dropped == 0 {
        (out, dropped) = layout(c, reserve);
    }
    if dropped > 0 {
        append(&mut out, &[trailer(dropped)]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn render_json(v: &Value) -> String {
        render(v.to_string().as_bytes()).unwrap()
    }

    fn button(name: &str, page: bool) -> Value {
        json!({"role": "push button", "name": name, "bounds": [10, 20, 30, 40], "page": page})
    }

    fn tree(records: &[Value]) -> Value {
        json!({"windows": [], "focused_window": null, "records": records, "dropped": 0})
    }

    #[test]
    fn element_line_has_index_role_name_value_states_and_bounds() {
        let rec = json!({
            "role": "entry", "name": "Search", "value": "rust", "states": ["focused", "checked"],
            "bounds": [5, 6, 700, 30], "page": true,
        });
        let out = render_json(&tree(&[rec, button("Go", true)]));
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(
            lines[1],
            "[1] entry \"Search\" = rust {focused,checked} @5,6,700,30"
        );
        assert_eq!(lines[2], "[2] push button \"Go\" @10,20,30,40");
    }

    #[test]
    fn header_names_the_focused_window() {
        let mut t = tree(&[]);
        t["windows"] = json!([{"id": 7, "name": "Docs - Chromium"}, {"id": 8, "name": "x"}]);
        t["focused_window"] = json!(7);
        assert!(render_json(&t).starts_with("UI tree, focused window \"Docs - Chromium\"; "));
    }

    #[test]
    fn long_values_are_cut_and_page_text_cannot_break_the_line() {
        let long = "v".repeat(VALUE_MAX_CHARS + 50);
        let rec = json!({
            "role": "entry", "name": "a\"b\nc", "value": long, "bounds": [0, 0, 1, 1],
        });
        let out = render_json(&tree(&[rec]));
        let line = out.lines().nth(1).unwrap();
        let cut = format!("{}{ELLIPSIS}", "v".repeat(VALUE_MAX_CHARS));
        assert_eq!(line, format!("[1] entry \"a'b c\" = {cut} @0,0,1,1"));
        assert_eq!(out.lines().count(), 2);
    }

    #[test]
    fn page_content_comes_before_browser_chrome() {
        let out = render_json(&tree(&[button("Back", false), button("Buy", true)]));
        let lines: Vec<&str> = out.lines().collect();
        assert!(lines[1].starts_with("[1] push button \"Buy\""), "{out}");
        assert!(lines[2].starts_with("[2] push button \"Back\""), "{out}");
    }

    #[test]
    fn static_text_follows_the_elements_in_a_text_section() {
        let text =
            json!({"role": "label", "name": "Hello world", "bounds": [0, 0, 9, 9], "text": true});
        let out = render_json(&tree(&[text, button("Go", true)]));
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[2..], ["Text:", "Hello world"]);
    }

    #[test]
    fn output_fits_the_cap_and_counts_what_it_left_out() {
        let many: Vec<Value> = (0..400)
            .map(|i| button(&format!("button {i}"), true))
            .collect();
        let out = render_json(&tree(&many));
        assert!(out.len() <= OUTPUT_MAX_CHARS, "{}", out.len());
        let shown = out.lines().filter(|l| l.starts_with('[')).count();
        let last = out.lines().last().unwrap();
        assert_eq!(last, format!("(truncated: {} more elements)", 400 - shown));
        assert!(shown > 0 && shown < 400);
    }

    #[test]
    fn helper_side_drops_are_reported_even_when_everything_else_fits() {
        let mut t = tree(&[button("Go", true)]);
        t["dropped"] = json!(12);
        let out = render_json(&t);
        assert_eq!(out.lines().last().unwrap(), "(truncated: 12 more elements)");
        assert!(out.len() <= OUTPUT_MAX_CHARS);
    }

    #[test]
    fn text_that_does_not_fit_is_counted_not_cut() {
        let line = "w".repeat(TEXT_LINE_MAX_CHARS);
        let texts: Vec<Value> = (0..40)
            .map(|_| json!({"role": "label", "name": line, "bounds": [0, 0, 1, 1], "text": true}))
            .collect();
        let out = render_json(&tree(&texts));
        assert!(out.len() <= OUTPUT_MAX_CHARS, "{}", out.len());
        let shown = out.lines().filter(|l| *l == line).count();
        assert_eq!(
            out.lines().last().unwrap(),
            format!("(truncated: {} more elements)", 40 - shown)
        );
    }

    #[test]
    fn a_password_value_is_never_shown_whatever_the_helper_sends() {
        let rec = json!({
            "role": "password text", "name": "Password", "value": "hunter2-TESTSECRET",
            "bounds": [1, 2, 3, 4], "states": ["focused"],
        });
        let out = render_json(&tree(&[rec]));
        assert!(!out.contains("hunter2"), "{out}");
        assert_eq!(
            out.lines().nth(1).unwrap(),
            "[1] password text \"Password\" = [redacted] {focused} @1,2,3,4"
        );
        let empty = json!({"role": "password text", "name": "PIN", "bounds": [0, 0, 1, 1]});
        let out = render_json(&tree(&[empty]));
        assert!(
            !out.contains("redacted"),
            "an empty field shows no value: {out}"
        );
    }

    #[test]
    fn token_like_strings_are_redacted_in_names_values_text_and_titles() {
        let gh = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let sk = "sk-abcdefghijklmnopqrstuvwxyz123456";
        let entry = json!({
            "role": "entry", "name": format!("key {sk}"), "value": gh, "bounds": [0, 0, 1, 1],
        });
        let text = json!({
            "role": "paragraph", "name": "Authorization: Bearer abc123DEF456ghi", "text": true,
            "bounds": [0, 0, 1, 1],
        });
        let mut t = tree(&[entry, text]);
        t["windows"] = json!([{"id": 7, "name": format!("Settings {gh}")}]);
        t["focused_window"] = json!(7);
        let out = render_json(&t);
        for secret in [gh, sk, "abc123DEF456ghi"] {
            assert!(!out.contains(secret), "{secret} leaked: {out}");
        }
        assert_eq!(out.matches("[redacted]").count(), 4, "{out}");
        assert!(out.contains("Authorization: [redacted]"));
    }

    #[test]
    fn a_token_longer_than_the_cap_is_redacted_before_it_is_cut() {
        let long = format!("sk-{}", "a1B2".repeat(60));
        let rec = json!({"role": "entry", "name": "n", "value": long, "bounds": [0, 0, 1, 1]});
        let out = render_json(&tree(&[rec]));
        assert!(!out.contains("a1B2"), "{out}");
    }

    #[test]
    fn a_hostile_run_of_assignments_in_a_name_is_cut_and_fast() {
        let hostile = "token=x,".repeat(16_000);
        let rec =
            json!({"role": "entry", "name": hostile, "value": hostile, "bounds": [0, 0, 1, 1]});
        let start = std::time::Instant::now();
        let out = render_json(&tree(&[rec]));
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "{:?}",
            start.elapsed()
        );
        assert!(out.contains(ELLIPSIS), "{out}");
        assert!(out.chars().count() < 600, "{out}");
    }

    #[test]
    fn non_json_is_an_error() {
        assert!(render(b"not json").is_err());
    }
}
