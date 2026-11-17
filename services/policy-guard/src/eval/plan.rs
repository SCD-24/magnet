//! The `plan` tool: the agent worker executes its actions against the agent's plan store. The
//! guard decides who may call which action; the store's SQL functions enforce the same limits again.

use serde_json::Value;

use super::{Decision, STAGE_HARD};

/// Tool-ref prefix of the plan tool: its actions work on the agent's plans.
pub const PLAN_TOOL_PREFIX: &str = "plan@";

/// The only `internal:` destination of the plan tool: the agent worker's plan store.
pub const INTERNAL_PLAN_DESTINATION: &str = "internal:plan";

/// The create action, version pinned: it opens a plan. Lead only.
pub const PLAN_CREATE_TOOL_REF: &str = "plan@1:create";

/// The show action, version pinned: it reads a plan. The only READ action of the tool.
pub const PLAN_SHOW_TOOL_REF: &str = "plan@1:show";

/// The update action, version pinned: it changes a plan's tasks. Lead only.
pub const PLAN_UPDATE_TOOL_REF: &str = "plan@1:update";

/// The task action, version pinned: it reports on plan tasks. A sub-agent reports on its own task.
pub const PLAN_TASK_TOOL_REF: &str = "plan@1:task";

/// The verify action, version pinned: it records a verification of a task. Lead only.
pub const PLAN_VERIFY_TOOL_REF: &str = "plan@1:verify";

/// The review action, version pinned: it starts a review of the plan. Lead only.
pub const PLAN_REVIEW_TOOL_REF: &str = "plan@1:review";

/// The record-review action, version pinned: only the reviewer the runtime starts may call it.
pub const PLAN_RECORD_REVIEW_TOOL_REF: &str = "plan@1:record_review";

/// The finding action, version pinned: it settles a review finding. Lead only.
pub const PLAN_FINDING_TOOL_REF: &str = "plan@1:finding";

/// The map action, version pinned: it reads or writes the repository map. A sub-agent only reads.
pub const PLAN_MAP_TOOL_REF: &str = "plan@1:map";

/// The checks action, version pinned: it sets the plan's checks. Lead only.
pub const PLAN_CHECKS_TOOL_REF: &str = "plan@1:checks";

/// The ship action, version pinned: it ships the plan. Lead only.
pub const PLAN_SHIP_TOOL_REF: &str = "plan@1:ship";

/// The state action, version pinned: it changes the plan's state. Lead only.
pub const PLAN_STATE_TOOL_REF: &str = "plan@1:state";

/// The note action, version pinned: it adds a note to a plan.
pub const PLAN_NOTE_TOOL_REF: &str = "plan@1:note";

/// The decision action, version pinned: it records a decision on a plan.
pub const PLAN_DECISION_TOOL_REF: &str = "plan@1:decision";

/// Every plan action the guard accepts: a later version or action needs its own rules.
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

/// The actions only the lead may call: a sub-agent never changes the plan itself.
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

/// Refusal: `plan@1:record_review` from a caller that is not the reviewer the runtime started.
const REASON_REVIEWER_ONLY: &str = "plan_reviewer_only";
/// Refusal: a sub-agent called a lead-only action, or a reviewer one outside its two.
const REASON_LEAD_ONLY: &str = "plan_lead_only";
/// Refusal: the sub-agent was started without a plan.
const REASON_NOT_LINKED: &str = "plan_not_linked";
/// Refusal: the call names a plan other than the sub-agent's own.
const REASON_NOT_YOURS: &str = "plan_not_yours";
/// Refusal: the call names plan tasks other than exactly the sub-agent's own.
const REASON_TASK_NOT_YOURS: &str = "plan_task_not_yours";
/// Refusal: a sub-agent's map call that is not a read.
const REASON_MAP_READ_ONLY: &str = "plan_map_read_only";

/// The `op` of a map call that only reads.
const MAP_OP_READ: &str = "read";

/// Whether `tool_ref` names a plan action.
#[must_use]
pub fn is_plan_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(PLAN_TOOL_PREFIX)
}

/// Whether `tool_ref` is one of the plan actions the guard accepts (exact match).
#[must_use]
pub fn is_plan_action(tool_ref: &str) -> bool {
    PLAN_REFS.contains(&tool_ref)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (an accepted plan action):
/// the guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_plan_action(tool_ref)
}

/// Whether the call is a map read: `plan@1:map` with `op` equal to `"read"`.
fn is_map_read(arguments: &Value) -> bool {
    arguments.get("op").and_then(Value::as_str) == Some(MAP_OP_READ)
}

/// Whether the call's result shows stored plan content to the model: `plan@1:show`, and
/// `plan@1:map` when it reads.
#[must_use]
pub fn plan_shows_content(tool_ref: &str, arguments: &Value) -> bool {
    tool_ref == PLAN_SHOW_TOOL_REF || (tool_ref == PLAN_MAP_TOOL_REF && is_map_read(arguments))
}

/// Who proposes a plan action: the lead (an ordinary task) or a sub-agent with its row's plan link.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanCaller<'a> {
    /// Whether the proposing task is a sub-agent's child task.
    pub is_sub: bool,
    /// The plan the sub-agent was started for.
    pub plan_id: Option<&'a str>,
    /// The plan task the sub-agent was started for.
    pub plan_task_id: Option<&'a str>,
    /// The review the sub-agent was started for; set only on the reviewer the runtime starts.
    pub review_id: Option<&'a str>,
}

/// The plan tool's caller limits: `None` for anything that is not a plan action and for a call
/// the caller may make, otherwise a BLOCK at stage `hard_rules`.
#[must_use]
pub fn plan_check(caller: &PlanCaller<'_>, tool_ref: &str, arguments: &Value) -> Option<Decision> {
    if !is_plan_action(tool_ref) {
        return None;
    }
    refusal(caller, tool_ref, arguments).map(|reason| Decision::block(STAGE_HARD, reason))
}

/// Why `caller` may not make this accepted plan call; `None` when it may.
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

/// The per-action limits of a sub-agent on its own plan: its one task, and a map read.
fn own_scope(caller: &PlanCaller<'_>, tool_ref: &str, arguments: &Value) -> Option<&'static str> {
    match tool_ref {
        PLAN_TASK_TOOL_REF if !names_only_task(caller.plan_task_id, arguments) => {
            Some(REASON_TASK_NOT_YOURS)
        }
        PLAN_MAP_TOOL_REF if !is_map_read(arguments) => Some(REASON_MAP_READ_ONLY),
        _ => None,
    }
}

/// Whether `arguments.ids` is an array holding exactly `task_id`; never without a task id.
fn names_only_task(task_id: Option<&str>, arguments: &Value) -> bool {
    let Some(task_id) = task_id else {
        return false;
    };
    let ids = arguments.get("ids").and_then(Value::as_array);
    ids.is_some_and(|ids| matches!(ids.as_slice(), [only] if only.as_str() == Some(task_id)))
}
