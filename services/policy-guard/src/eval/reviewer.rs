//! The reviewer sub-agent's fixed tool set. A sub-agent whose row carries a `review_id` is the
//! reviewer the runtime starts for a plan review: it never spawns and calls only read-only tools.
//! The rule narrows the sub-agent's ceiling; it never allows what any other stage refuses.

use serde_json::Value;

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
