use serde_json::Value;

use super::{Decision, STAGE_HARD};

pub const PLAN_TOOL_PREFIX: &str = "plan@";

pub const INTERNAL_PLAN_DESTINATION: &str = "internal:plan";

pub const PLAN_CREATE_TOOL_REF: &str = "plan@1:create";

pub const PLAN_SHOW_TOOL_REF: &str = "plan@1:show";

pub const PLAN_UPDATE_TOOL_REF: &str = "plan@1:update";

pub const PLAN_TASK_TOOL_REF: &str = "plan@1:task";

pub const PLAN_VERIFY_TOOL_REF: &str = "plan@1:verify";

pub const PLAN_REVIEW_TOOL_REF: &str = "plan@1:review";

pub const PLAN_RECORD_REVIEW_TOOL_REF: &str = "plan@1:record_review";

pub const PLAN_FINDING_TOOL_REF: &str = "plan@1:finding";

pub const PLAN_MAP_TOOL_REF: &str = "plan@1:map";

pub const PLAN_CHECKS_TOOL_REF: &str = "plan@1:checks";

pub const PLAN_SHIP_TOOL_REF: &str = "plan@1:ship";

pub const PLAN_STATE_TOOL_REF: &str = "plan@1:state";

pub const PLAN_NOTE_TOOL_REF: &str = "plan@1:note";

pub const PLAN_DECISION_TOOL_REF: &str = "plan@1:decision";

pub const PLAN_REFS: [&str; 14] = [
    PLAN_CREATE_TOOL_REF,
    PLAN_SHOW_TOOL_REF,
    PLAN_UPDATE_TOOL_REF,
    PLAN_TASK_TOOL_REF,
    PLAN_VERIFY_TOOL_REF,
    PLAN_REVIEW_TOOL_REF,
    PLAN_RECORD_REVIEW_TOOL_REF,
    PLAN_FINDING_TOOL_REF,
    PLAN_MAP_TOOL_REF,
    PLAN_CHECKS_TOOL_REF,
    PLAN_SHIP_TOOL_REF,
    PLAN_STATE_TOOL_REF,
    PLAN_NOTE_TOOL_REF,
    PLAN_DECISION_TOOL_REF,
];

const LEAD_ONLY_REFS: [&str; 8] = [
    PLAN_CREATE_TOOL_REF,
    PLAN_UPDATE_TOOL_REF,
    PLAN_VERIFY_TOOL_REF,
    PLAN_REVIEW_TOOL_REF,
    PLAN_FINDING_TOOL_REF,
    PLAN_CHECKS_TOOL_REF,
    PLAN_SHIP_TOOL_REF,
    PLAN_STATE_TOOL_REF,
];

const REASON_REVIEWER_ONLY: &str = "plan_reviewer_only";
const REASON_LEAD_ONLY: &str = "plan_lead_only";
const REASON_NOT_LINKED: &str = "plan_not_linked";
const REASON_NOT_YOURS: &str = "plan_not_yours";
const REASON_TASK_NOT_YOURS: &str = "plan_task_not_yours";
const REASON_MAP_READ_ONLY: &str = "plan_map_read_only";

const MAP_OP_READ: &str = "read";

#[must_use]
pub fn is_plan_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(PLAN_TOOL_PREFIX)
}

#[must_use]
pub fn is_plan_action(tool_ref: &str) -> bool {
    PLAN_REFS.contains(&tool_ref)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_plan_action(tool_ref)
}

fn is_map_read(arguments: &Value) -> bool {
    arguments.get("op").and_then(Value::as_str) == Some(MAP_OP_READ)
}

#[must_use]
pub fn plan_shows_content(tool_ref: &str, arguments: &Value) -> bool {
    tool_ref == PLAN_SHOW_TOOL_REF || (tool_ref == PLAN_MAP_TOOL_REF && is_map_read(arguments))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanCaller<'a> {
    pub is_sub: bool,
    pub plan_id: Option<&'a str>,
    pub plan_task_id: Option<&'a str>,
    pub review_id: Option<&'a str>,
}

#[must_use]
pub fn plan_check(caller: &PlanCaller<'_>, tool_ref: &str, arguments: &Value) -> Option<Decision> {
    if !is_plan_action(tool_ref) {
        return None;
    }
    refusal(caller, tool_ref, arguments).map(|reason| Decision::block(STAGE_HARD, reason))
}

fn refusal(caller: &PlanCaller<'_>, tool_ref: &str, arguments: &Value) -> Option<&'static str> {
    let record_review = tool_ref == PLAN_RECORD_REVIEW_TOOL_REF;
    if record_review && caller.review_id.is_none() {
        return Some(REASON_REVIEWER_ONLY);
    }
    if !caller.is_sub {
        return None;
    }
    if LEAD_ONLY_REFS.contains(&tool_ref) {
        return Some(REASON_LEAD_ONLY);
    }
    let Some(plan_id) = caller.plan_id else {
        return Some(REASON_NOT_LINKED);
    };
    if caller.review_id.is_some() && !record_review && tool_ref != PLAN_SHOW_TOOL_REF {
        return Some(REASON_LEAD_ONLY);
    }
    let named = arguments.get("plan").and_then(Value::as_str);
    if !record_review && named != Some(plan_id) {
        return Some(REASON_NOT_YOURS);
    }
    own_scope(caller, tool_ref, arguments)
}

fn own_scope(caller: &PlanCaller<'_>, tool_ref: &str, arguments: &Value) -> Option<&'static str> {
    match tool_ref {
        PLAN_TASK_TOOL_REF if !names_only_task(caller.plan_task_id, arguments) => {
            Some(REASON_TASK_NOT_YOURS)
        }
        PLAN_MAP_TOOL_REF if !is_map_read(arguments) => Some(REASON_MAP_READ_ONLY),
        _ => None,
    }
}

fn names_only_task(task_id: Option<&str>, arguments: &Value) -> bool {
    let Some(task_id) = task_id else {
        return false;
    };
    let ids = arguments.get("ids").and_then(Value::as_array);
    ids.is_some_and(|ids| matches!(ids.as_slice(), [only] if only.as_str() == Some(task_id)))
}
