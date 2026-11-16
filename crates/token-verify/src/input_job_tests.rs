//! Unit tests for the `run_job` mapping.

use serde_json::{json, Value};

use crate::input::{
    input_of, is_control_free, PROGRAM_COMMAND_MAX_CHARS, RUN_JOB_MINUTES_CODEC_MAX,
    RUN_JOB_MINUTES_DEFAULT, RUN_JOB_MINUTES_MIN,
};

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn run_job(arguments: Value) -> Option<Vec<String>> {
    input_of("computer@1:run_job", &arguments).map(|i| {
        assert_eq!(i.kind, "run_job");
        i.args
    })
}

fn strs(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| (*a).to_owned()).collect()
}

#[test]
fn defaults_fill_five_args() {
    let default = RUN_JOB_MINUTES_DEFAULT.to_string();
    assert_eq!(
        run_job(json!({"name": "build", "command": "make"})),
        Some(strs(&["build", "make", &default, "", ""]))
    );
}

#[test]
fn options_fill_their_slots() {
    assert_eq!(
        run_job(json!({"name": "b", "command": "make", "minutes": 5, "cwd": "~/proj"})),
        Some(strs(&["b", "make", "5", "proj", ""]))
    );
    assert_eq!(
        run_job(json!({"name": "b", "command": "make", "cwd": "~/p", "net": "registries"})),
        Some(strs(&["b", "make", "30", "p", "registries"]))
    );
    let min = RUN_JOB_MINUTES_MIN.to_string();
    let max = RUN_JOB_MINUTES_CODEC_MAX.to_string();
    assert_eq!(
        run_job(json!({"name": "b", "command": "c", "minutes": RUN_JOB_MINUTES_MIN})),
        Some(strs(&["b", "c", &min, "", ""]))
    );
    assert_eq!(
        run_job(json!({"name": "b", "command": "c", "minutes": RUN_JOB_MINUTES_CODEC_MAX})),
        Some(strs(&["b", "c", &max, "", ""]))
    );
}

#[test]
fn invalid_arguments_map_to_nothing() {
    let long = "x".repeat(PROGRAM_COMMAND_MAX_CHARS + 1);
    for a in [
        json!({"name": "b", "command": "c", "minutes": 0}),
        json!({"name": "b", "command": "c", "minutes": 121}),
        json!({"name": "b", "command": "c", "minutes": "5"}),
        json!({"name": "Bad", "command": "c"}),
        json!({"name": "", "command": "c"}),
        json!({"command": "c"}),
        json!({"name": "b"}),
        json!({"name": "b", "command": ""}),
        json!({"name": "b", "command": "a\0b"}),
        json!({"name": "b", "command": long}),
        json!({"name": "b", "command": "c", "net": "registries"}),
        json!({"name": "b", "command": "c", "cwd": "~/p", "net": "other"}),
        json!({"name": "b", "command": "c", "cwd": "/"}),
        json!({"name": "b", "command": "c", "cwd": "~/a/../b"}),
        json!({"name": "b", "command": "c", "safe": true}),
        json!({"name": "b", "command": "c", "timeout_s": 5}),
    ] {
        assert_eq!(run_job(a.clone()), None, "{a}");
    }
}

#[test]
fn run_job_is_not_control_free() {
    assert!(!is_control_free("run_job"));
}
