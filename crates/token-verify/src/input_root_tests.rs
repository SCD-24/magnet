//! Unit tests for the `exec_root` tool mapping and its separation from `exec`.

use serde_json::{json, Value};

use crate::input::{input_of, Input, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};

const ROOT: &str = "computer@1:exec_root";
const EXEC: &str = "computer@1:exec";

#[test]
fn exec_root_maps_to_its_own_kind() {
    let args = json!({"command": "id", "timeout_s": 30});
    assert_eq!(
        input_of(ROOT, &args),
        Some(Input {
            kind: "exec_root",
            args: vec!["id".into(), "30".into()]
        })
    );
    assert_eq!(input_of(EXEC, &args).map(|i| i.kind), Some("exec"));
}

#[test]
fn exec_root_rejects_missing_or_bad_command() {
    let root = |a: Value| input_of(ROOT, &a);
    assert_eq!(root(json!({"timeout_s": 30})), None);
    assert_eq!(root(json!({"command": "", "timeout_s": 30})), None);
    assert_eq!(root(json!({"command": 5, "timeout_s": 30})), None);
}

#[test]
fn exec_root_rejects_bad_timeout() {
    let root = |a: Value| input_of(ROOT, &a);
    assert_eq!(root(json!({"command": "id"})), None);
    assert_eq!(root(json!({"command": "id", "timeout_s": "30"})), None);
    assert_eq!(root(json!({"command": "id", "timeout_s": 1.5})), None);
    let below = json!({"command": "id", "timeout_s": EXEC_TIMEOUT_MIN_S - 1});
    let above = json!({"command": "id", "timeout_s": EXEC_TIMEOUT_MAX_S + 1});
    assert_eq!(root(below), None);
    assert_eq!(root(above), None);
    let edge = json!({"command": "id", "timeout_s": EXEC_TIMEOUT_MAX_S});
    assert!(root(edge).is_some());
}

#[test]
fn exec_root_rejects_unknown_extra_arg() {
    let args = json!({"command": "id", "timeout_s": 30, "cwd": "/"});
    assert_eq!(input_of(ROOT, &args), None);
    assert_eq!(input_of(EXEC, &args), None);
}

#[test]
fn tool_ref_decides_kind_so_neither_accepts_the_others_kind() {
    let args = json!({"command": "id", "timeout_s": 30});
    let root = input_of(ROOT, &args).unwrap();
    let exec = input_of(EXEC, &args).unwrap();
    assert_ne!(root.kind, exec.kind);
    assert_eq!(root.args, exec.args);
    assert_eq!(input_of("computer@1:exec_roo", &args), None);
    assert_eq!(input_of("computer@1:exec_root2", &args), None);
}
