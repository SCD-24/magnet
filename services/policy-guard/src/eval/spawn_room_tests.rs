//! Spawns of room work: the room grant rule, and the rules that still apply in rooms.

use serde_json::{json, Value};

use super::*;
use crate::config::{AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF};

const LIMITS: Limits = Limits {
    max_depth: 2,
    max_concurrent: 20,
    max_total: 50,
};

fn args(tools: &Value) -> Value {
    json!({"brief_sha256": "0", "isolation": null, "name_sha256": "0", "skills": [], "tools": tools})
}

/// The reason of `check_spawn` of `tools` by a parent holding every tool; `allow` for `None`.
fn reason_of(tools: &Value, in_room: bool, depth: i32, total: i32) -> String {
    let holds = |_: &str, _: &str| true;
    let facts = SpawnFacts {
        in_room,
        parent_depth: depth,
        running: 0,
        total,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: None,
    };
    check_spawn(&args(tools), &facts).map_or("allow".to_string(), |d| d.reason)
}

fn in_room(tools: &Value) -> String {
    reason_of(tools, true, 0, 0)
}

#[test]
fn room_work_reaches_the_later_rules_with_an_empty_or_plain_grant() {
    assert_eq!(in_room(&json!([])), "allow");
    let files = json!([{"tool_id": "files", "actions": ["read"]}]);
    assert_eq!(in_room(&files), "allow");
}

#[test]
fn room_work_never_grants_the_rooms_tool_whatever_the_action() {
    for action in ["read", "post", "list"] {
        let tools = json!([{"tool_id": "rooms", "actions": [action]}]);
        assert_eq!(in_room(&tools), REASON_ROOM_GRANT_REFUSED, "{action}");
    }
    assert_eq!(REASON_ROOM_GRANT_REFUSED, "spawn_room_grant_refused");
}

#[test]
fn room_work_never_grants_delegation_or_messages() {
    for tool in [DELEGATE_TOOL_REF, AGENT_MESSAGE_TOOL_REF] {
        for actions in [json!([]), json!([""])] {
            let tools = json!([{"tool_id": tool, "actions": actions}]);
            assert_eq!(in_room(&tools), REASON_ROOM_GRANT_REFUSED, "{tool}");
        }
    }
}

#[test]
fn outside_rooms_the_rooms_tool_keeps_its_usual_rules() {
    let read = json!([{"tool_id": "rooms", "actions": ["read"]}]);
    assert_eq!(reason_of(&read, false, 0, 0), "allow");
    let post = json!([{"tool_id": "rooms", "actions": ["post"]}]);
    assert_eq!(reason_of(&post, false, 0, 0), REASON_NEVER_GRANTABLE);
}

#[test]
fn depth_and_total_limits_still_refuse_room_work() {
    let none = json!([]);
    assert_eq!(reason_of(&none, true, 2, 0), "sub_agent_depth_exceeded");
    assert_eq!(reason_of(&none, true, 0, 50), REASON_TOTAL_REACHED);
}

/// The reason of `check_spawn` of `a` by a parent holding every tool.
fn reason_of_args(a: &Value, in_room: bool) -> String {
    let holds = |_: &str, _: &str| true;
    let facts = SpawnFacts {
        in_room,
        parent_depth: 0,
        running: 0,
        total: 0,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: None,
    };
    check_spawn(a, &facts).map_or("allow".to_string(), |d| d.reason)
}

#[test]
fn room_work_refuses_the_rooms_delegation_or_message_tool() {
    let ids = ["rooms", "magnet.delegate", "magnet.send_agent_message"];
    for id in ids {
        for action in ["read", "post", ""] {
            let tools = json!([{"tool_id": id, "actions": [action]}]);
            assert_eq!(in_room(&tools), REASON_ROOM_GRANT_REFUSED, "{id} {action}");
        }
    }
}

/// #804 I2: a versioned or action-carrying tool id is no tool id; the request is malformed, in
/// a room or out of it, and the never-grantable check never has to read it as a ref.
#[test]
fn a_tool_id_that_is_a_tool_ref_is_refused_as_malformed_in_and_out_of_rooms() {
    let ids = [
        "rooms@1",
        "rooms@1:post",
        "magnet.delegate@2",
        "magnet.send_agent_message@1",
        "secrets@1",
        "computer@1",
    ];
    for id in ids {
        let tools = json!([{"tool_id": id, "actions": ["post"]}]);
        assert_eq!(in_room(&tools), "spawn_arguments_invalid", "{id} in room");
        assert_eq!(
            reason_of(&tools, false, 0, 0),
            "spawn_arguments_invalid",
            "{id}"
        );
    }
}

#[test]
fn a_never_grantable_tool_is_refused_in_and_out_of_rooms() {
    let entries = [
        ("rooms", "post"),
        ("secrets", "get"),
        ("routines", "create"),
        ("computer", "exec_root"),
        ("computer", "install_packages"),
        ("plan", "update"),
        ("magnet.delegate", ""),
        ("magnet.send_agent_message", ""),
    ];
    for (id, action) in entries {
        let tools = json!([{"tool_id": id, "actions": [action]}]);
        assert_eq!(
            reason_of(&tools, false, 0, 0),
            REASON_NEVER_GRANTABLE,
            "{id}"
        );
        if !ROOM_SPAWN_REFUSED_TOOLS.contains(&split_tool_ref(id).0) {
            assert_eq!(in_room(&tools), REASON_NEVER_GRANTABLE, "{id} in room");
        }
    }
    let unversioned = json!([{"tool_id": "computer", "actions": ["click"]}]);
    assert_eq!(reason_of(&unversioned, false, 0, 0), "allow");
}

#[test]
fn in_room_work_the_room_rule_fires_after_the_parse_and_before_never_grantable() {
    let post = json!([{"tool_id": "rooms", "actions": ["post"]}]);
    assert_eq!(in_room(&post), REASON_ROOM_GRANT_REFUSED);
    let mut unparsable = args(&post);
    unparsable.as_object_mut().unwrap().remove("skills");
    assert_eq!(reason_of_args(&unparsable, true), "spawn_arguments_invalid");
}

#[test]
fn in_room_work_a_bad_repo_or_review_id_keeps_its_reason() {
    let files = json!([{"tool_id": "files", "actions": ["read"]}]);
    let mut bad_repo = args(&files);
    bad_repo["repo"] = json!("/etc");
    assert_eq!(reason_of_args(&bad_repo, true), "spawn_arguments_invalid");
    let mut bad_review = args(&files);
    bad_review["review_id"] = json!("short");
    assert_eq!(reason_of_args(&bad_review, true), "spawn_arguments_invalid");
}
