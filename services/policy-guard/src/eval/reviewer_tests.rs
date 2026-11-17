//! Tests of the reviewer's fixed tool set: each allowed ref passes, and every other call is
//! refused with its reason.

use serde_json::{json, Value};

use super::reviewer::review_spawn_check;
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

/// A valid review id: 26 characters.
const REVIEW_ID: &str = "01JD0000000000000000000000";

/// Spawn arguments with `tools`, and `review_id` when given.
fn spawn_args(review_id: Option<Value>, tools: &Value) -> Value {
    let mut args = json!({"skills": [], "tools": tools});
    if let Some(id) = review_id {
        args["review_id"] = id;
    }
    args
}

/// The spawn tools of the eight reviewer actions.
fn reviewer_tools() -> Value {
    json!([
        {"tool_id": "computer", "actions": ["exec"]},
        {"tool_id": "files", "actions": ["read", "list", "grep", "glob"]},
        {"tool_id": "plan", "actions": ["show", "record_review"]},
        {"tool_id": "skills", "actions": ["read"]},
    ])
}

#[test]
fn a_spawn_without_review_id_is_not_checked_here() {
    let tools = json!([{"tool_id": "files", "actions": ["write"]}]);
    assert_eq!(review_spawn_check(&spawn_args(None, &tools), true), None);
}

#[test]
fn a_review_spawn_of_the_reviewer_actions_passes() {
    let args = spawn_args(Some(json!(REVIEW_ID)), &reviewer_tools());
    assert_eq!(review_spawn_check(&args, false), None);
}

#[test]
fn a_review_spawn_outside_the_reviewer_actions_is_refused() {
    for (tool, action) in [
        ("files", "write"),
        ("computer", "run_job"),
        ("plan", "note"),
        ("web_fetch", "fetch"),
    ] {
        let mut tools = reviewer_tools();
        let extra = json!({"tool_id": tool, "actions": [action]});
        tools.as_array_mut().unwrap().push(extra);
        let args = spawn_args(Some(json!(REVIEW_ID)), &tools);
        let got = review_spawn_check(&args, false);
        assert_eq!(
            got,
            Some(refused("reviewer_spawn_tools")),
            "{tool} {action}"
        );
    }
}

#[test]
fn a_review_spawn_with_an_invalid_review_id_is_refused() {
    for id in [json!(26), json!(&REVIEW_ID[1..])] {
        let args = spawn_args(Some(id.clone()), &reviewer_tools());
        let got = review_spawn_check(&args, false);
        assert_eq!(got, Some(refused("spawn_arguments_invalid")), "{id}");
    }
}

#[test]
fn a_review_spawn_from_a_sub_agent_is_refused() {
    let args = spawn_args(Some(json!(REVIEW_ID)), &reviewer_tools());
    let got = review_spawn_check(&args, true);
    assert_eq!(got, Some(refused("reviewer_spawn_lead_only")));
}
