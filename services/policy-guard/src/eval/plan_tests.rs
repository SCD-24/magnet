//! Tests of the plan tool's accepted refs and of its caller limits, one rule at a time.

use serde_json::{json, Value};

use super::plan::{is_worker_executed, PLAN_REFS};
use super::{is_plan_action, plan_check, Decision, PlanCaller, STAGE_HARD};

const PLAN: &str = "01HZX0000000000000000000PA";
const OTHER_PLAN: &str = "01HZX0000000000000000000PB";
const TASK: &str = "T1";
const REVIEW: &str = "01HZX0000000000000000000RV";
const LEAD_ONLY: [&str; 8] = [
    "plan@1:create",
    "plan@1:update",
    "plan@1:verify",
    "plan@1:review",
    "plan@1:finding",
    "plan@1:checks",
    "plan@1:ship",
    "plan@1:state",
];

const LEAD: PlanCaller<'static> = PlanCaller {
    is_sub: false,
    plan_id: None,
    plan_task_id: None,
    review_id: None,
};
/// A sub-agent started for task `TASK` of plan `PLAN`.
const WORKER: PlanCaller<'static> = PlanCaller {
    is_sub: true,
    plan_id: Some(PLAN),
    plan_task_id: Some(TASK),
    review_id: None,
};
/// The reviewer the runtime starts for review `REVIEW` of plan `PLAN`.
const REVIEWER: PlanCaller<'static> = PlanCaller {
    is_sub: true,
    plan_id: Some(PLAN),
    plan_task_id: None,
    review_id: Some(REVIEW),
};

fn own() -> Value {
    json!({"plan": PLAN})
}

fn refused(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

#[test]
fn the_fourteen_refs_are_plan_actions_and_worker_executed_and_nothing_else_is() {
    assert_eq!(PLAN_REFS.len(), 14);
    for tool_ref in PLAN_REFS {
        assert!(is_plan_action(tool_ref), "{tool_ref}");
        assert!(is_worker_executed(tool_ref), "{tool_ref}");
        assert!(super::is_worker_executed(tool_ref), "{tool_ref}");
    }
    for tool_ref in ["plan@2:show", "plan@1:delete"] {
        assert!(!is_plan_action(tool_ref), "{tool_ref}");
        assert!(!is_worker_executed(tool_ref), "{tool_ref}");
        assert!(!super::is_worker_executed(tool_ref), "{tool_ref}");
    }
}

#[test]
fn anything_that_is_not_a_plan_action_is_not_checked() {
    for tool_ref in ["plan@2:show", "plan@1:delete", "mail@1:send"] {
        assert_eq!(plan_check(&WORKER, tool_ref, &Value::Null), None);
    }
}

#[test]
fn a_lead_is_refused_only_record_review() {
    for tool_ref in PLAN_REFS {
        let got = plan_check(&LEAD, tool_ref, &Value::Null);
        if tool_ref == "plan@1:record_review" {
            assert_eq!(got, Some(refused("plan_reviewer_only")));
        } else {
            assert_eq!(got, None, "{tool_ref}");
        }
    }
}

#[test]
fn record_review_belongs_to_the_reviewer() {
    let args = Value::Null;
    assert_eq!(plan_check(&REVIEWER, "plan@1:record_review", &args), None);
    let got = plan_check(&WORKER, "plan@1:record_review", &args);
    assert_eq!(got, Some(refused("plan_reviewer_only")));
}

#[test]
fn a_sub_agent_never_calls_a_lead_only_action() {
    for tool_ref in LEAD_ONLY {
        assert_eq!(plan_check(&LEAD, tool_ref, &own()), None, "{tool_ref}");
        let got = plan_check(&WORKER, tool_ref, &own());
        assert_eq!(got, Some(refused("plan_lead_only")), "{tool_ref}");
    }
}

#[test]
fn a_sub_agent_without_a_plan_link_calls_no_plan_action() {
    let unlinked = PlanCaller {
        plan_id: None,
        ..WORKER
    };
    assert_eq!(plan_check(&WORKER, "plan@1:show", &own()), None);
    let got = plan_check(&unlinked, "plan@1:show", &own());
    assert_eq!(got, Some(refused("plan_not_linked")));
    let reviewer = PlanCaller {
        plan_id: None,
        ..REVIEWER
    };
    let got = plan_check(&reviewer, "plan@1:record_review", &Value::Null);
    assert_eq!(got, Some(refused("plan_not_linked")));
}

#[test]
fn a_reviewer_calls_only_show_and_record_review() {
    assert_eq!(plan_check(&REVIEWER, "plan@1:show", &own()), None);
    assert_eq!(plan_check(&WORKER, "plan@1:note", &own()), None);
    let read = json!({"plan": PLAN, "op": "read"});
    for (tool_ref, args) in [
        ("plan@1:note", own()),
        ("plan@1:decision", own()),
        ("plan@1:map", read),
        ("plan@1:task", json!({"plan": PLAN, "ids": [TASK]})),
    ] {
        let got = plan_check(&REVIEWER, tool_ref, &args);
        assert_eq!(got, Some(refused("plan_lead_only")), "{tool_ref}");
    }
}

#[test]
fn a_sub_agent_names_only_its_own_plan() {
    for tool_ref in ["plan@1:show", "plan@1:note", "plan@1:decision"] {
        assert_eq!(plan_check(&WORKER, tool_ref, &own()), None, "{tool_ref}");
        for args in [
            json!({"plan": OTHER_PLAN}),
            json!({"plan": [PLAN]}),
            json!({}),
            Value::Null,
        ] {
            let got = plan_check(&WORKER, tool_ref, &args);
            assert_eq!(got, Some(refused("plan_not_yours")), "{tool_ref} {args}");
        }
    }
    let other = json!({"plan": OTHER_PLAN});
    let got = plan_check(&REVIEWER, "plan@1:show", &other);
    assert_eq!(got, Some(refused("plan_not_yours")));
    assert_eq!(plan_check(&REVIEWER, "plan@1:record_review", &other), None);
}

#[test]
fn a_sub_agent_reports_only_on_its_own_task() {
    let mine = json!({"plan": PLAN, "ids": [TASK]});
    assert_eq!(plan_check(&WORKER, "plan@1:task", &mine), None);
    for ids in [
        json!(["T2"]),
        json!([TASK, "T2"]),
        json!([]),
        json!(TASK),
        Value::Null,
    ] {
        let args = json!({"plan": PLAN, "ids": ids});
        let got = plan_check(&WORKER, "plan@1:task", &args);
        assert_eq!(got, Some(refused("plan_task_not_yours")), "{args}");
    }
    let no_task = PlanCaller {
        plan_task_id: None,
        ..WORKER
    };
    let got = plan_check(&no_task, "plan@1:task", &mine);
    assert_eq!(got, Some(refused("plan_task_not_yours")));
}

#[test]
fn a_sub_agent_only_reads_the_map() {
    let read = json!({"plan": PLAN, "op": "read"});
    assert_eq!(plan_check(&WORKER, "plan@1:map", &read), None);
    for op in [json!("write"), json!(["read"]), Value::Null] {
        let args = json!({"plan": PLAN, "op": op});
        let got = plan_check(&WORKER, "plan@1:map", &args);
        assert_eq!(got, Some(refused("plan_map_read_only")), "{args}");
        assert_eq!(plan_check(&LEAD, "plan@1:map", &args), None, "{args}");
    }
}
