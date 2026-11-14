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
    let holds = |t: &str| held.contains(&t);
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
    let holds = |_: &str| true;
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
    let holds = |_: &str| true;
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
fn a_room_task_cannot_spawn() {
    let holds = |_: &str| true;
    let facts = SpawnFacts {
        in_room: true,
        parent_depth: 0,
        running: 0,
        total: 0,
        limits: LIMITS,
        holds: &holds,
        parent_ceiling: None,
    };
    let d = check_spawn(&args(&json!([])), &facts);
    assert_eq!(reason(d.as_ref()), "spawn_not_in_rooms");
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
        let tool_ref = format!("{tool}@1:{action}");
        let d = check_call(&tool_ref, Some(&grant(GrantMode::Allow)), &c).unwrap();
        assert_eq!(d.reason, "sub_agent_never_grantable", "{entry}");
    }
    assert!(never_grantable(DELEGATE_TOOL_REF, ""));
    assert!(never_grantable(AGENT_MESSAGE_TOOL_REF, ""));
}

/// Every first-party action and whether a sub-agent may be granted it. A new catalogue action
/// fails `the_catalogue_is_fully_classified` until it is listed here.
const CLASSIFIED: &[(&str, &str, bool)] = &[
    ("web_fetch", "fetch", true),
    ("web_search", "search", true),
    ("files", "read", true),
    ("files", "view", true),
    ("files", "write", true),
    ("files", "list", true),
    ("files", "delete", true),
    ("files", "grep", true),
    ("files", "glob", true),
    ("files", "edit", true),
    ("computer", "move", true),
    ("computer", "click", true),
    ("computer", "type", true),
    ("computer", "key", true),
    ("computer", "scroll", true),
    ("computer", "exec", true),
    ("computer", "exec_root", false),
    ("computer", "wait_for", true),
    ("computer", "set_value", true),
    ("computer", "ui_tree", true),
    ("computer", "screenshot", true),
    ("computer", "install_packages", false),
    ("computer", "start_program", true),
    ("computer", "list_programs", true),
    ("computer", "program_logs", true),
    ("computer", "stop_program", true),
    ("computer", "keep_program_awake", true),
    ("computer", "wake_when", true),
    ("computer", "list_wakes", true),
    ("computer", "cancel_wake", true),
    ("routines", "list", false),
    ("routines", "create", false),
    ("routines", "update", false),
    ("routines", "pause", false),
    ("routines", "resume", false),
    ("routines", "delete", false),
    ("skills", "read", true),
    ("skills", "propose", false),
    ("secrets", "request", false),
    ("secrets", "list", false),
    ("rooms", "list", true),
    ("rooms", "read", true),
    ("rooms", "post", false),
];

/// `(tool, action)` pairs of `DEFAULT_AGENT_TOOLS` in the TypeScript catalogue.
fn catalogue() -> Vec<(String, String)> {
    let src = include_str!("../../../../packages/api-contract/src/first-party-tools.ts");
    let start = src.find("DEFAULT_AGENT_TOOLS").unwrap();
    let block = &src[start..start + src[start..].find("/** One seeded").unwrap()];
    let mut out = Vec::new();
    for seg in block.split("tool_id: '").skip(1) {
        let tool = seg.split('\'').next().unwrap();
        let acts = seg
            .split("actions: [")
            .nth(1)
            .unwrap()
            .split(']')
            .next()
            .unwrap();
        for a in acts.split('\'').skip(1).step_by(2) {
            out.push((tool.to_string(), a.to_string()));
        }
    }
    out
}

#[test]
fn the_catalogue_is_fully_classified() {
    let cat = catalogue();
    assert!(cat.len() >= 30, "catalogue parse found {}", cat.len());
    for (tool, action) in &cat {
        assert!(
            CLASSIFIED.iter().any(|(t, a, _)| t == tool && a == action),
            "{tool}:{action} is neither grantable nor never-grantable in CLASSIFIED"
        );
    }
    for (tool, action, grantable) in CLASSIFIED {
        // `skills:propose` is in the skills schema but not in the default agent allowlist.
        let schema_only = (*tool, *action) == ("skills", "propose");
        assert!(
            schema_only || cat.iter().any(|(t, a)| t == tool && a == action),
            "{tool}:{action} is not in the catalogue"
        );
        assert_eq!(never_grantable(tool, action), !grantable, "{tool}:{action}");
    }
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
