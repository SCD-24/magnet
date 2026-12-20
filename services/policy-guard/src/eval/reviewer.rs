use serde_json::Value;

use super::tool_ref::parse_tool_ref;
use super::{Decision, STAGE_HARD};

pub const REVIEWER_REFS: &[&str] = &[
    "files@1:read",
    "files@1:list",
    "files@1:grep",
    "files@1:glob",
    EXEC_TOOL_REF,
    "skills@1:read",
    "plan@1:show",
    "plan@1:record_review",
];

const EXEC_TOOL_REF: &str = "computer@1:exec";

const REASON_NO_SPAWN: &str = "reviewer_no_spawn";
const REASON_TOOL_NOT_ALLOWED: &str = "reviewer_tool_not_allowed";
const REASON_EXEC_NOT_SAFE: &str = "reviewer_exec_not_safe";
const REASON_SPAWN_ARGS: &str = "spawn_arguments_invalid";
const REASON_SPAWN_LEAD_ONLY: &str = "reviewer_spawn_lead_only";
const REASON_SPAWN_TOOLS: &str = "reviewer_spawn_tools";
const REVIEW_ID_LEN: usize = 26;

#[must_use]
pub fn reviewer_check(is_spawn: bool, tool_ref: &str, arguments: &Value) -> Option<Decision> {
    refusal(is_spawn, tool_ref, arguments).map(|reason| Decision::block(STAGE_HARD, reason))
}

fn refusal(is_spawn: bool, tool_ref: &str, arguments: &Value) -> Option<&'static str> {
    if is_spawn {
        return Some(REASON_NO_SPAWN);
    }
    if !REVIEWER_REFS.contains(&tool_ref) {
        return Some(REASON_TOOL_NOT_ALLOWED);
    }
    if tool_ref == EXEC_TOOL_REF && !is_safe_exec(arguments) {
        return Some(REASON_EXEC_NOT_SAFE);
    }
    None
}

fn is_safe_exec(arguments: &Value) -> bool {
    let safe = arguments.get("safe") == Some(&Value::Bool(true));
    let cwd = arguments.get("cwd").and_then(Value::as_str);
    safe && cwd.is_some_and(|c| !c.is_empty()) && arguments.get("net").is_none()
}

#[must_use]
pub fn review_spawn_check(args: &Value, from_sub_agent: bool) -> Option<Decision> {
    let review_id = args.get("review_id")?;
    let reason = if review_id
        .as_str()
        .is_none_or(|id| id.chars().count() != REVIEW_ID_LEN)
    {
        REASON_SPAWN_ARGS
    } else if from_sub_agent {
        REASON_SPAWN_LEAD_ONLY
    } else if !tools_within_reviewer_refs(args) {
        REASON_SPAWN_TOOLS
    } else {
        return None;
    };
    Some(Decision::block(STAGE_HARD, reason))
}

fn tools_within_reviewer_refs(args: &Value) -> bool {
    let Some(entries) = args.get("tools").and_then(Value::as_array) else {
        return false;
    };
    entries.iter().all(|e| {
        let tool = e.get("tool_id").and_then(Value::as_str);
        let actions = e.get("actions").and_then(Value::as_array);
        let (Some(tool), Some(actions)) = (tool, actions) else {
            return false;
        };
        actions.iter().all(|a| {
            a.as_str().is_some_and(|a| {
                REVIEWER_REFS
                    .iter()
                    .filter_map(|r| parse_tool_ref(r))
                    .any(|(t, _, ra)| (t, ra) == (tool, a))
            })
        })
    })
}
