//! The reviewer sub-agent's fixed tool set. A sub-agent whose row carries a `review_id` is the
//! reviewer the runtime starts for a plan review: it never spawns and calls only read-only tools.
//! The rule narrows the sub-agent's ceiling; it never allows what any other stage refuses.
//! A spawn whose arguments carry a `review_id` starts such a reviewer: only a lead proposes it, and
//! it asks for no tool action outside the reviewer's set.

use serde_json::Value;

use super::tool_ref::parse_tool_ref;
use super::{Decision, STAGE_HARD};

/// The only tool refs a reviewer may call, version pinned.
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

/// The computer action a reviewer may call only as a safe run.
const EXEC_TOOL_REF: &str = "computer@1:exec";

/// Refusal: a reviewer proposed `SPAWN_SUBAGENT`.
const REASON_NO_SPAWN: &str = "reviewer_no_spawn";
/// Refusal: a reviewer called a tool ref outside [`REVIEWER_REFS`].
const REASON_TOOL_NOT_ALLOWED: &str = "reviewer_tool_not_allowed";
/// Refusal: a reviewer's exec that is not a safe run in a named folder without network.
const REASON_EXEC_NOT_SAFE: &str = "reviewer_exec_not_safe";
/// Refusal: a review spawn whose `review_id` is not a string of [`REVIEW_ID_LEN`] characters.
const REASON_SPAWN_ARGS: &str = "spawn_arguments_invalid";
/// Refusal: a review spawn proposed by a sub-agent; only a lead starts a reviewer.
const REASON_SPAWN_LEAD_ONLY: &str = "reviewer_spawn_lead_only";
/// Refusal: a review spawn asking for a tool action outside [`REVIEWER_REFS`].
const REASON_SPAWN_TOOLS: &str = "reviewer_spawn_tools";
/// Length of a review id (a ULID).
const REVIEW_ID_LEN: usize = 26;

/// The reviewer's limits, called only for a reviewer: `None` when it may make the call,
/// otherwise a BLOCK at stage `hard_rules`.
#[must_use]
pub fn reviewer_check(is_spawn: bool, tool_ref: &str, arguments: &Value) -> Option<Decision> {
    refusal(is_spawn, tool_ref, arguments).map(|reason| Decision::block(STAGE_HARD, reason))
}

/// Why a reviewer may not make this call; `None` when it may.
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

/// Whether an exec is a safe run: `safe` is the boolean `true`, `cwd` is a non-empty string, and
/// there is no `net` key at all (a `null` value included). A safe run has no network and cannot
/// change the working tree; the pair with `net` is refused here, not left to the runtime.
fn is_safe_exec(arguments: &Value) -> bool {
    let safe = arguments.get("safe") == Some(&Value::Bool(true));
    let cwd = arguments.get("cwd").and_then(Value::as_str);
    safe && cwd.is_some_and(|c| !c.is_empty()) && arguments.get("net").is_none()
}

/// The spawn-time half of the reviewer's limits: `None` for a spawn without a `review_id` key;
/// otherwise a BLOCK at stage `hard_rules` unless the `review_id` is valid, the proposer is a lead
/// (`from_sub_agent` false) and every requested tool action is one of [`REVIEWER_REFS`]. Skills are
/// not limited here: the spawn's own rule bounds them by the parent.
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

/// Whether `args.tools` is an array whose every entry has a string `tool_id` and an `actions`
/// array of strings, each `(tool_id, action)` that of an entry of [`REVIEWER_REFS`] (the version
/// is not compared: spawn arguments carry none).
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
