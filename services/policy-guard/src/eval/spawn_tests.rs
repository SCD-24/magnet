//! Spawn and sub-agent ceiling tests.

use serde_json::{json, Value};

use super::super::{AgentMode, Outcome, RiskClass, Rule, RuleMode, Scope};
use super::*;
use crate::config::{
    AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF, NEVER_GRANTABLE_TO_SUB_AGENTS,
    SPAWN_SUBAGENT_TOOL_REF,
};

const LIMITS: Limits = Limits {
    max_depth: 2,
    max_concurrent: 20,
    max_total: 50,
};

fn args(tools: &Value) -> Value {
    json!({"brief_sha256": "0", "isolation": null, "name_sha256": "0", "skills": [], "tools": tools})
}

fn ceiling(tools: &Value, skills: &Value) -> Ceiling {
    Ceiling::from_json(tools, skills)
}

/// `check_spawn` of `a` by a parent that holds `held` tool ids.
fn spawn_check(
    a: &Value,
    held: &[&str],
    depth: i32,
    running: i32,
    parent: Option<&Ceiling>,
) -> Option<Decision> {
    let holds = |t: &str, _: &str| held.contains(&t);
    let facts = SpawnFacts {
        in_room: false,
        parent_depth: depth,
        running,
        total: running,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: parent,
    };
    check_spawn(a, &facts)
}

/// `check_spawn` of an empty request by a user's task whose tree has `running` sub-agents running
/// out of `total` ever created.
fn count_check(running: i32, total: i32) -> Option<Decision> {
    let holds = |_: &str, _: &str| true;
    let facts = SpawnFacts {
        in_room: false,
        parent_depth: 0,
        running,
        total,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: None,
    };
    check_spawn(&args(&json!([])), &facts)
}

fn reason(d: Option<&Decision>) -> &str {
    d.map_or("allow", |d| d.reason.as_str())
}

fn grant(mode: GrantMode) -> Grant {
    Grant {
        mode,
        limits: Value::Null,
        actions: Some(crate::eval::every_test_actions()),
    }
}

fn eval(hard: Option<Decision>, rules: &[Rule], taint: &[String]) -> Decision {
    let a = Value::Null;
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: SPAWN_SUBAGENT_TOOL_REF,
        destination: "",
        host: None,
        arguments: &a,
        taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &[],
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules,
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    evaluate_spawn(&ctx, hard)
}

#[test]
fn a_spawn_within_the_parents_grants_is_allowed() {
    let a = args(&json!([{"tool_id": "files", "actions": ["read", "list"]}]));
    assert_eq!(
        reason(spawn_check(&a, &["files"], 0, 0, None).as_ref()),
        "allow"
    );
    let d = eval(None, &[], &[]);
    assert_eq!(
        (d.outcome, d.reason.as_str()),
        (Outcome::Allow, "spawn_allow")
    );
}

#[test]
fn depth_and_concurrency_are_limited() {
    let a = args(&json!([]));
    assert_eq!(reason(spawn_check(&a, &[], 1, 0, None).as_ref()), "allow");
    assert_eq!(
        reason(spawn_check(&a, &[], 2, 0, None).as_ref()),
        "sub_agent_depth_exceeded"
    );
    assert_eq!(reason(spawn_check(&a, &[], 0, 19, None).as_ref()), "allow");
    assert_eq!(
        reason(spawn_check(&a, &[], 0, 20, None).as_ref()),
        "sub_agent_limit_reached"
    );
}

#[test]
fn the_total_ever_created_is_limited_whatever_is_still_running() {
    assert_eq!(reason(count_check(0, 49).as_ref()), "allow");
    let at_cap = count_check(0, 50);
    assert_eq!(reason(at_cap.as_ref()), REASON_TOTAL_REACHED);
    assert_eq!(REASON_TOTAL_REACHED, "sub_agent_total_reached");
    let d = at_cap.unwrap();
    assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Block, STAGE_HARD));
    assert_eq!(reason(count_check(0, 51).as_ref()), REASON_TOTAL_REACHED);
}

#[test]
fn the_total_is_reported_before_the_running_count_and_after_the_depth() {
    // Below the total, the running count alone decides.
    assert_eq!(
        reason(count_check(20, 49).as_ref()),
        "sub_agent_limit_reached"
    );
    // At both limits the total wins: waiting for sub-agents to end never lifts it.
    assert_eq!(reason(count_check(20, 50).as_ref()), REASON_TOTAL_REACHED);
    let holds = |_: &str, _: &str| true;
    let too_deep = SpawnFacts {
        in_room: false,
        parent_depth: 2,
        running: 20,
        total: 50,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: None,
    };
    assert_eq!(
        reason(check_spawn(&args(&json!([])), &too_deep).as_ref()),
        "sub_agent_depth_exceeded"
    );
}

#[test]
fn widening_tools_or_actions_is_blocked() {
    let a = args(&json!([{"tool_id": "files", "actions": ["read"]}]));
    assert_eq!(
        reason(spawn_check(&a, &["web_fetch"], 0, 0, None).as_ref()),
        "sub_agent_tool_not_granted"
    );
    let c = ceiling(
        &json!([{"tool_id": "files", "actions": ["list"]}]),
        &json!([]),
    );
    assert_eq!(
        reason(spawn_check(&a, &["files"], 1, 0, Some(&c)).as_ref()),
        "sub_agent_tool_not_granted"
    );
    let bad = json!({"tools": "nope", "skills": []});
    assert_eq!(
        reason(spawn_check(&bad, &[], 0, 0, None).as_ref()),
        "spawn_arguments_invalid"
    );
}

#[test]
fn a_grandchild_cannot_exceed_its_parents_ceiling() {
    let c = ceiling(
        &json!([{"tool_id": "files", "actions": ["read"]}]),
        &json!(["s1"]),
    );
    let ok = args(&json!([{"tool_id": "files", "actions": ["read"]}]));
    assert_eq!(
        reason(spawn_check(&ok, &["files"], 1, 0, Some(&c)).as_ref()),
        "allow"
    );
    let wider = args(&json!([{"tool_id": "files", "actions": ["read", "write"]}]));
    assert_eq!(
        reason(spawn_check(&wider, &["files"], 1, 0, Some(&c)).as_ref()),
        "sub_agent_tool_not_granted"
    );
    let mut with_skill = args(&json!([]));
    with_skill["skills"] = json!(["s2"]);
    assert_eq!(
        reason(spawn_check(&with_skill, &[], 1, 0, Some(&c)).as_ref()),
        "sub_agent_skill_not_granted"
    );
}

#[test]
fn a_call_outside_the_ceiling_is_blocked_and_a_revoked_grant_blocks() {
    let c = ceiling(
        &json!([{"tool_id": "files", "actions": ["read"]}]),
        &json!([]),
    );
    let allow = grant(GrantMode::Allow);
    assert!(check_call("files@1:read", Some(&allow), &c).is_none());
    let outside = check_call("files@1:write", Some(&allow), &c).unwrap();
    assert_eq!(
        (outside.outcome, outside.reason.as_str()),
        (Outcome::Block, "sub_agent_tool_not_granted")
    );
    for revoked in [None, Some(grant(GrantMode::Deny))] {
        let d = check_call("files@1:read", revoked.as_ref(), &c).unwrap();
        assert_eq!(d.reason, "sub_agent_tool_not_granted");
    }
    // An approval-mode grant stays grantable: it still asks the user downstream.
    let approve = grant(GrantMode::Approve);
    assert!(check_call("files@1:read", Some(&approve), &c).is_none());
}

/// The `(tool, action)` a constant entry stands for.
fn sample(entry: &str) -> (String, String) {
    match entry.split_once(':') {
        Some((t, "*")) => (t.to_string(), "anything".to_string()),
        Some((t, a)) => (t.to_string(), a.to_string()),
        None => (entry.to_string(), String::new()),
    }
}

#[test]
fn every_never_grantable_entry_is_refused_at_spawn_and_as_a_call() {
    for entry in NEVER_GRANTABLE_TO_SUB_AGENTS {
        let (tool, action) = sample(entry);
        let a = args(&json!([{"tool_id": tool, "actions": [action]}]));
        let held = [tool.as_str()];
        assert_eq!(
            reason(spawn_check(&a, &held, 0, 0, None).as_ref()),
            "sub_agent_never_grantable",
            "{entry}"
        );
        let c = ceiling(&json!([{"tool_id": tool, "actions": [action]}]), &json!([]));
        // A bare id (no action) is its own tool ref, as `magnet.delegate` is.
        let tool_ref = if action.is_empty() {
            tool.clone()
        } else {
            format!("{tool}@1:{action}")
        };
        let d = check_call(&tool_ref, Some(&grant(GrantMode::Allow)), &c).unwrap();
        assert_eq!(d.reason, "sub_agent_never_grantable", "{entry}");
    }
    assert!(never_grantable(DELEGATE_TOOL_REF, ""));
    assert!(never_grantable(AGENT_MESSAGE_TOOL_REF, ""));
}

/// The work-item tool is the lead's alone (#860): a spawn that names any of its actions is refused
/// as never grantable, whether the parent holds the tool or not, and a call by a sub-agent too.
#[test]
fn a_spawn_naming_work_item_is_never_grantable() {
    for action in [
        "create", "show", "list", "fact", "state", "handoff", "update",
    ] {
        let a = args(&json!([{"tool_id": "work_item", "actions": [action]}]));
        for held in [&["work_item"][..], &[][..]] {
            assert_eq!(
                reason(spawn_check(&a, held, 0, 0, None).as_ref()),
                "sub_agent_never_grantable",
                "{action} held={held:?}"
            );
        }
        let c = ceiling(
            &json!([{"tool_id": "work_item", "actions": [action]}]),
            &json!([]),
        );
        let d = check_call(
            &format!("work_item@1:{action}"),
            Some(&grant(GrantMode::Allow)),
            &c,
        );
        assert_eq!(reason(d.as_ref()), "sub_agent_never_grantable", "{action}");
    }
    // A spawn that names work_item with no action list is not allowed either (malformed request).
    let bare = args(&json!([{"tool_id": "work_item"}]));
    assert!(spawn_check(&bare, &["work_item"], 0, 0, None).is_some());
}

/// `ask_user` is never held by a sub-agent (#958 L1): a spawn that names it is refused whether the
/// parent holds it or not, and a call by a sub-agent is refused even with a grant and a ceiling.
#[test]
fn a_spawn_naming_ask_user_is_never_grantable() {
    let a = args(&json!([{"tool_id": "ask_user", "actions": ["ask"]}]));
    for held in [&["ask_user"][..], &[][..]] {
        assert_eq!(
            reason(spawn_check(&a, held, 0, 0, None).as_ref()),
            "sub_agent_never_grantable",
            "held={held:?}"
        );
    }
    let c = ceiling(
        &json!([{"tool_id": "ask_user", "actions": ["ask"]}]),
        &json!([]),
    );
    let d = check_call("ask_user@1:ask", Some(&grant(GrantMode::Allow)), &c);
    assert_eq!(reason(d.as_ref()), "sub_agent_never_grantable");
}

#[test]
fn desktop_hold_covers_mouse_and_keyboard_only() {
    for a in DESKTOP_HELD_ACTIONS {
        assert!(is_desktop_held(&format!("computer@1:{a}")), "{a}");
    }
    for r in [
        "computer@1:exec",
        "computer@1:screenshot",
        "files@1:write",
        "files@1:read",
        "web_fetch@1:fetch",
    ] {
        assert!(!is_desktop_held(r), "{r}");
    }
}

#[test]
fn user_rules_and_taint_apply_to_a_spawn_as_to_a_delegation() {
    let deny = Rule {
        scope: Scope::User,
        scope_ref: None,
        conditions: json!({"tool_ref": SPAWN_SUBAGENT_TOOL_REF}),
        mode: RuleMode::Deny,
        always_ask: false,
        expired: false,
    };
    let d = eval(None, &[deny], &[]);
    assert_eq!(d.outcome, Outcome::Block);
    let asked = eval(None, &[], &["web".to_string()]);
    assert_eq!(asked.outcome, Outcome::Ask);
    let blocked = eval(Some(Decision::block(STAGE_HARD, "x")), &[], &[]);
    assert_eq!(blocked.reason, "x");
}

/// #804 G4: a sub-agent whose ceiling lists `files:read` is refused an action the ceiling does
/// not list, one the catalogue does not know, another case of a listed one, and a wildcard.
#[test]
fn a_sub_agent_call_with_an_unknown_action_is_outside_its_ceiling() {
    let c = ceiling(
        &json!([{"tool_id": "files", "actions": ["read"]}]),
        &json!([]),
    );
    let allow = grant(GrantMode::Allow);
    assert!(check_call("files@1:read", Some(&allow), &c).is_none());
    for tool_ref in [
        "files@1:format",
        "files@1:READ",
        "files@1:*",
        "files@1:read ",
        "files@1",
    ] {
        let d = check_call(tool_ref, Some(&allow), &c).expect(tool_ref);
        assert_eq!(
            (d.outcome, d.reason.as_str()),
            (Outcome::Block, REASON_NOT_GRANTED),
            "{tool_ref}"
        );
    }
    // A wildcard in the ceiling's own list is a literal entry too: it permits no real action.
    let wild = ceiling(&json!([{"tool_id": "files", "actions": ["*"]}]), &json!([]));
    assert!(!wild.permits("files", "read"));
    assert!(!wild.permits("files", "format"));
}

#[test]
fn a_spawn_asking_an_action_the_parents_grant_lacks_is_refused() {
    // The parent holds `files` but only its `read` action (a grant with an action list, #804).
    let g = Grant {
        actions: Some(vec!["read".to_string()]),
        ..grant(GrantMode::Allow)
    };
    let holds = |_: &str, action: &str| g.covers_action(action);
    let facts = SpawnFacts {
        in_room: false,
        parent_depth: 0,
        running: 0,
        total: 0,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: None,
    };
    let ok = args(&json!([{"tool_id": "files", "actions": ["read"]}]));
    assert_eq!(reason(check_spawn(&ok, &facts).as_ref()), "allow");
    let more = args(&json!([{"tool_id": "files", "actions": ["read", "delete"]}]));
    assert_eq!(
        reason(check_spawn(&more, &facts).as_ref()),
        REASON_NOT_GRANTED
    );
}

/// #804 I2: a requested `tool_id` is a bare id; `:` and `@` make it a tool ref and the request is
/// refused as malformed, before any grant lookup.
#[test]
fn a_spawn_tool_id_with_a_colon_or_an_at_sign_is_refused() {
    for id in [
        "files@1",
        "files@1:read",
        "files:read",
        "@files",
        "fi:les",
        "files@",
        "",
    ] {
        let a = args(&json!([{"tool_id": id, "actions": ["read"]}]));
        let d = spawn_check(&a, &["files", id], 0, 0, None).expect(id);
        assert_eq!(d.reason, "spawn_arguments_invalid", "{id}");
    }
    let ok = args(&json!([{"tool_id": "files", "actions": ["read"]}]));
    assert!(spawn_check(&ok, &["files"], 0, 0, None).is_none());
    let mcp = args(&json!([{"tool_id": "mcp_01HZX_github", "actions": ["create_issue"]}]));
    assert!(spawn_check(&mcp, &["mcp_01HZX_github"], 0, 0, None).is_none());
}

/// #804: a ref that does not parse is no call a sub-agent may make, whatever its ceiling lists,
/// and holds no desktop.
#[test]
fn a_sub_agent_call_with_an_unparsable_ref_is_blocked() {
    let c = ceiling(
        &json!([{"tool_id": "", "actions": [""]}, {"tool_id": "files", "actions": ["read"]}]),
        &json!([]),
    );
    let allow = grant(GrantMode::Allow);
    for bad in [
        "",
        "@1:",
        "files@0:read",
        "files@1:",
        "files@1:read:x",
        "files",
    ] {
        let d = check_call(bad, Some(&allow), &c).expect(bad);
        assert_eq!(d.reason, "sub_agent_tool_not_granted", "{bad:?}");
        assert!(!is_desktop_held(bad), "{bad:?}");
    }
    assert!(check_call("files@1:read", Some(&allow), &c).is_none());
}
