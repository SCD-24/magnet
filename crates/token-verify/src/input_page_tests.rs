//! Unit tests for the `read_page` mapping.

use serde_json::{json, Value};

use crate::input::{input_of, is_control_free};

const URL: &str = "https://example.com/a";

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn read_page(arguments: Value) -> Option<Vec<String>> {
    input_of("computer@1:read_page", &arguments).map(|i| {
        assert_eq!(i.kind, "read_page");
        i.args
    })
}

fn strs(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| (*a).to_owned()).collect()
}

#[test]
fn defaults_fill_four_args() {
    assert_eq!(
        read_page(json!({"url": URL})),
        Some(strs(&[URL, "0", "6000", "false"]))
    );
}

#[test]
fn every_option_is_carried() {
    assert_eq!(
        read_page(json!({"url": URL, "offset": 12, "max_chars": 8000, "use_login": true})),
        Some(strs(&[URL, "12", "8000", "true"]))
    );
    assert_eq!(
        read_page(json!({"url": URL, "use_login": false})),
        Some(strs(&[URL, "0", "6000", "false"]))
    );
}

#[test]
fn bad_types_ranges_and_extra_args_are_refused() {
    for bad in [
        json!({}),
        json!({"url": 7}),
        json!({"url": null}),
        json!({"url": URL, "offset": -1}),
        json!({"url": URL, "offset": "1"}),
        json!({"url": URL, "offset": 1.5}),
        json!({"url": URL, "max_chars": 0}),
        json!({"url": URL, "max_chars": 8001}),
        json!({"url": URL, "max_chars": "10"}),
        json!({"url": URL, "use_login": "true"}),
        json!({"url": URL, "use_login": 1}),
        json!({"url": URL, "extra": 1}),
    ] {
        assert_eq!(read_page(bad.clone()), None, "{bad}");
    }
    assert!(input_of("computer@1:read_page", &json!("x")).is_none());
}

#[test]
fn read_page_is_not_control_free() {
    assert!(!is_control_free("read_page"));
}
