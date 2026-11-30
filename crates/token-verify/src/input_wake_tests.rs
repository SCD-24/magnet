//! Unit tests for the wake shapes: `wake_when`, `list_wakes` and `cancel_wake`.

use serde_json::{json, Value};

use crate::input::{input_of, is_control_free, Input, PROGRAM_NAME_MAX_CHARS};
use crate::input_wake::{
    WAKE_ID_MAX_CHARS, WAKE_NOTE_MAX_CHARS, WAKE_TIMEOUT_MINUTES_CODEC_MAX,
    WAKE_TIMEOUT_MINUTES_MIN,
};

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn wake_input(action: &str, args: Value) -> Option<Input> {
    input_of(&format!("computer@1:{action}"), &args)
}

/// The `wake_when` input of `note`, `timeout` and `program`, absent ones as empty strings.
fn wake_when(note: &str, timeout: &str, program: &str) -> Input {
    Input {
        kind: "wake_when",
        args: vec![note.to_owned(), timeout.to_owned(), program.to_owned()],
    }
}

#[test]
fn wake_when_maps_a_timer_and_a_program_wake() {
    assert_eq!(
        wake_input("wake_when", json!({"note": "check"})),
        Some(wake_when("check", "", ""))
    );
    assert_eq!(
        wake_input("wake_when", json!({"note": "check", "timeout_minutes": 30})),
        Some(wake_when("check", "30", ""))
    );
    assert_eq!(
        wake_input("wake_when", json!({"note": "check", "program": "web-1_a"})),
        Some(wake_when("check", "", "web-1_a"))
    );
    let both = json!({"note": "n", "timeout_minutes": 5, "program": "web"});
    assert_eq!(
        wake_input("wake_when", both),
        Some(wake_when("n", "5", "web"))
    );
}

#[test]
fn wake_when_note_and_timeout_bounds_are_inclusive() {
    let longest = "é".repeat(WAKE_NOTE_MAX_CHARS);
    assert_eq!(
        wake_input("wake_when", json!({"note": longest.clone()})),
        Some(wake_when(&longest, "", ""))
    );
    for minutes in [WAKE_TIMEOUT_MINUTES_MIN, WAKE_TIMEOUT_MINUTES_CODEC_MAX] {
        let args = json!({"note": "n", "timeout_minutes": minutes});
        assert_eq!(
            wake_input("wake_when", args),
            Some(wake_when("n", &minutes.to_string(), ""))
        );
    }
}

#[test]
fn invalid_wake_when_arguments_map_to_nothing() {
    let too_long_note = "a".repeat(WAKE_NOTE_MAX_CHARS + 1);
    let too_long_name = "a".repeat(PROGRAM_NAME_MAX_CHARS + 1);
    let cases = [
        json!({}),
        json!({"note": ""}),
        json!({"note": too_long_note}),
        json!({"note": 5}),
        json!({"note": "n", "timeout_minutes": 0}),
        json!({"note": "n", "timeout_minutes": WAKE_TIMEOUT_MINUTES_CODEC_MAX + 1}),
        json!({"note": "n", "timeout_minutes": 1.5}),
        json!({"note": "n", "timeout_minutes": "5"}),
        json!({"note": "n", "timeout_minutes": null}),
        json!({"note": "n", "program": "Web"}),
        json!({"note": "n", "program": "-web"}),
        json!({"note": "n", "program": too_long_name}),
        json!({"note": "n", "program": 5}),
        json!({"note": "n", "extra": 1}),
    ];
    for bad in cases {
        assert_eq!(wake_input("wake_when", bad.clone()), None, "{bad}");
    }
    assert_eq!(input_of("computer@1:wake_when", &json!([])), None);
}

#[test]
fn list_wakes_takes_no_arguments_or_an_agent_id() {
    assert_eq!(
        wake_input("list_wakes", json!({})),
        Some(Input {
            kind: "list_wakes",
            args: vec![]
        })
    );
    assert_eq!(wake_input("list_wakes", json!({"extra": 1})), None);
    assert_eq!(
        wake_input("list_wakes", json!({"agent_id": AGENT})),
        Some(Input {
            kind: "list_wakes",
            args: vec![AGENT.to_owned()]
        })
    );
    for bad in BAD_AGENT_IDS {
        let args = json!({"agent_id": bad});
        assert_eq!(wake_input("list_wakes", args.clone()), None, "{args}");
    }
    let extra = json!({"agent_id": AGENT, "extra": 1});
    assert_eq!(wake_input("list_wakes", extra), None);
}

/// A canonical agent ULID.
const AGENT: &str = "01JC00000000000000000000AA";
/// Values that are not one.
const BAD_AGENT_IDS: [&str; 6] = [
    "",
    "01jc00000000000000000000aa",
    "01JC0000000000000000000IAA",
    "01JC0000000000000000AA",
    "01JC00000000000000000000AAA",
    "01JC-0000000000000000000AA",
];

#[test]
fn cancel_wake_maps_an_optional_agent_id() {
    let named = json!({"wake_id": "01JC0000000000000000000000", "agent_id": AGENT});
    assert_eq!(
        wake_input("cancel_wake", named),
        Some(Input {
            kind: "cancel_wake",
            args: vec!["01JC0000000000000000000000".to_owned(), AGENT.to_owned()]
        })
    );
    for bad in BAD_AGENT_IDS {
        let args = json!({"wake_id": "01JC", "agent_id": bad});
        assert_eq!(wake_input("cancel_wake", args.clone()), None, "{args}");
    }
    let null = json!({"wake_id": "01JC", "agent_id": null});
    assert_eq!(wake_input("cancel_wake", null), None);
}

#[test]
fn cancel_wake_maps_an_alphanumeric_id() {
    let longest = "Z".repeat(WAKE_ID_MAX_CHARS);
    for id in ["01JC0000000000000000000000", longest.as_str()] {
        assert_eq!(
            wake_input("cancel_wake", json!({"wake_id": id})),
            Some(Input {
                kind: "cancel_wake",
                args: vec![id.to_owned()]
            })
        );
    }
}

#[test]
fn invalid_cancel_wake_arguments_map_to_nothing() {
    let too_long = "a".repeat(WAKE_ID_MAX_CHARS + 1);
    for bad in [
        json!({}),
        json!({"wake_id": ""}),
        json!({"wake_id": too_long}),
        json!({"wake_id": "01JC-0000"}),
        json!({"wake_id": "01JC 0000"}),
        json!({"wake_id": "01JCé"}),
        json!({"wake_id": 5}),
        json!({"wake_id": "01JC", "extra": 1}),
    ] {
        assert_eq!(wake_input("cancel_wake", bad.clone()), None, "{bad}");
    }
}

#[test]
fn the_wake_actions_are_control_free() {
    for kind in ["wake_when", "list_wakes", "cancel_wake"] {
        assert!(is_control_free(kind), "{kind}");
    }
    for kind in ["wake_when_x", "wake", "CANCEL_WAKE"] {
        assert!(!is_control_free(kind), "{kind}");
    }
}
