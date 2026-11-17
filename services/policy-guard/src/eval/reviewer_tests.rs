//! Tests of the reviewer's fixed tool set: each allowed ref passes, and every other call is
//! refused with its reason.

use serde_json::{json, Value};

use super::{reviewer_check, Decision, REVIEWER_REFS, STAGE_HARD};

/// The one reviewer ref with argument limits.
const EXEC: &str = "computer@1:exec";

/// A BLOCK at stage `hard_rules` with `reason`.
fn refused(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

/// A safe exec in a named folder, without network.
fn safe_exec() -> Value {
    json!({"command": "ls", "cwd": "~/repo", "safe": true})
}

#[test]
fn each_reviewer_ref_passes() {
    assert_eq!(REVIEWER_REFS.len(), 8);
    for tool_ref in REVIEWER_REFS {
        let args = if *tool_ref == EXEC {
            safe_exec()
        } else {
            json!({})
        };
        assert_eq!(reviewer_check(false, tool_ref, &args), None, "{tool_ref}");
    }
}

#[test]
fn a_reviewer_never_spawns() {
    let got = reviewer_check(true, "magnet.spawn_subagent", &json!({}));
    assert_eq!(got, Some(refused("reviewer_no_spawn")));
}

#[test]
fn a_ref_outside_the_set_is_refused() {
    for tool_ref in [
        "files@1:write",
        "files@1:edit",
        "files@1:delete",
        "computer@1:run_job",
        "web_fetch@1:fetch",
        "plan@1:note",
    ] {
        let got = reviewer_check(false, tool_ref, &json!({}));
        assert_eq!(
            got,
            Some(refused("reviewer_tool_not_allowed")),
            "{tool_ref}"
        );
    }
}

#[test]
fn an_exec_that_is_not_a_safe_run_is_refused() {
    for args in [
        json!({"command": "ls", "cwd": "~/repo", "safe": false}),
        json!({"command": "ls", "cwd": "~/repo"}),
        json!({"command": "ls", "cwd": "~/repo", "safe": "true"}),
        json!({"command": "ls", "safe": true}),
        json!({"command": "ls", "cwd": "", "safe": true}),
        json!({"command": "ls", "cwd": "~/repo", "net": "registries", "safe": true}),
        json!({"command": "ls", "cwd": "~/repo", "net": null, "safe": true}),
        Value::Null,
    ] {
        let got = reviewer_check(false, EXEC, &args);
        assert_eq!(got, Some(refused("reviewer_exec_not_safe")), "{args}");
    }
}
