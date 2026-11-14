//! Unit tests for the keep-awake shapes: `keep_awake_minutes` on `start_program` and the
//! `keep_program_awake` action.

use serde_json::{json, Value};

use crate::input::{
    input_of, is_control_free, Input, CONTROL_FREE_KINDS, KEEP_AWAKE_MINUTES_CODEC_MAX,
    KEEP_AWAKE_MINUTES_MIN, PROGRAM_NAME_MAX_CHARS,
};

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn program_input(action: &str, args: Value) -> Option<Input> {
    input_of(&format!("computer@1:{action}"), &args)
}

/// Out-of-range and non-integer minutes, shared by both shapes.
fn bad_minutes() -> [Value; 6] {
    [
        json!(0),
        json!(-1),
        json!(KEEP_AWAKE_MINUTES_CODEC_MAX + 1),
        json!(1.5),
        json!(5.0),
        json!("5"),
    ]
}

#[test]
fn keep_awake_minutes_leaves_the_start_program_args_unchanged() {
    for base in [
        json!({"name": "web", "command": "ls"}),
        json!({"name": "web", "command": "ls", "display": true}),
        json!({"name": "web", "command": "ls", "desktop": true}),
    ] {
        let plain = program_input("start_program", base.clone()).expect("plain start maps");
        for minutes in [KEEP_AWAKE_MINUTES_MIN, KEEP_AWAKE_MINUTES_CODEC_MAX] {
            let mut awake = base.clone();
            awake["keep_awake_minutes"] = json!(minutes);
            assert_eq!(program_input("start_program", awake), Some(plain.clone()));
        }
    }
}

#[test]
fn start_program_rejects_bad_keep_awake_minutes() {
    for minutes in bad_minutes() {
        let args = json!({"name": "web", "command": "ls", "keep_awake_minutes": minutes});
        assert_eq!(program_input("start_program", args), None, "{minutes}");
    }
    let extra = json!({"name": "web", "command": "ls", "keep_awake_minutes": 5, "extra": 1});
    assert_eq!(program_input("start_program", extra), None);
}

#[test]
fn keep_program_awake_maps_to_name_and_minutes() {
    for minutes in [KEEP_AWAKE_MINUTES_MIN, 30, KEEP_AWAKE_MINUTES_CODEC_MAX] {
        assert_eq!(
            program_input(
                "keep_program_awake",
                json!({"name": "web-1_a", "minutes": minutes})
            ),
            Some(Input {
                kind: "keep_program_awake",
                args: vec!["web-1_a".to_owned(), minutes.to_string()],
            })
        );
    }
}

#[test]
fn invalid_keep_program_awake_arguments_map_to_nothing() {
    let too_long_name = "a".repeat(PROGRAM_NAME_MAX_CHARS + 1);
    let mut cases = vec![
        json!({}),
        json!({"minutes": 5}),
        json!({"name": "web"}),
        json!({"name": "web", "minutes": 5, "extra": 1}),
        json!({"name": "Web", "minutes": 5}),
        json!({"name": "-web", "minutes": 5}),
        json!({"name": too_long_name, "minutes": 5}),
        json!({"name": 5, "minutes": 5}),
        json!({"name": "web", "minutes": null}),
    ];
    cases.extend(bad_minutes().map(|m| json!({"name": "web", "minutes": m})));
    for bad in cases {
        assert_eq!(
            program_input("keep_program_awake", bad.clone()),
            None,
            "{bad}"
        );
    }
    assert_eq!(input_of("computer@1:keep_program_awake", &json!([])), None);
}

#[test]
fn keep_program_awake_is_control_free_and_the_list_has_seven_kinds() {
    assert_eq!(
        CONTROL_FREE_KINDS,
        [
            "list_programs",
            "program_logs",
            "stop_program",
            "keep_program_awake",
            "wake_when",
            "list_wakes",
            "cancel_wake"
        ]
    );
    assert!(is_control_free("keep_program_awake"));
    for kind in ["keep_program_awake_x", "keep_program", "KEEP_PROGRAM_AWAKE"] {
        assert!(!is_control_free(kind), "{kind}");
    }
}
