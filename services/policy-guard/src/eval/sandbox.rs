//! Judge-skip reasons for sandbox actions: READ on files, computer, routines, rooms, skills,
//! secrets, plan, memory or work-item, reversible write on computer, rooms, secrets, plan,
//! ask-user, work-item or a `~/` home path of files.

use super::ask_user::ASK_USER_ASK_REF;
use super::memory::MEMORY_SEARCH_REF;
use super::rooms::ROOMS_POST_TOOL_REF;
use super::vm_home::writes_vm_home;
use super::work_item::{is_work_item_read, is_work_item_write};
use super::{
    is_ask_user_tool, is_computer_tool, is_files_tool, is_memory_tool, is_plan_action,
    is_plan_tool, is_rooms_action, is_rooms_tool, is_routines_tool, is_secrets_tool,
    is_skills_tool, is_work_item_action, is_work_item_tool, EvalCtx, RiskClass,
    INTERNAL_ASK_USER_DESTINATION, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_MEMORY_DESTINATION, INTERNAL_PLAN_DESTINATION, INTERNAL_ROOMS_DESTINATION,
    INTERNAL_ROUTINES_DESTINATION, INTERNAL_SECRETS_DESTINATION, INTERNAL_SKILLS_DESTINATION,
    INTERNAL_WORK_ITEM_DESTINATION,
};

/// Reasons a sandbox READ or reversible write skips the judge (see `sandbox_allow_reason`).
const REASON_COMPUTER_READ: &str = "computer_read";
const REASON_FILES_READ: &str = "files_read";
const REASON_ROUTINES_READ: &str = "routines_read";
const REASON_ROOMS_READ: &str = "rooms_read";
const REASON_SKILLS_READ: &str = "skills_read";
const REASON_SECRETS_READ: &str = "secrets_read";
const REASON_SECRETS_REQUEST: &str = "secrets_request";
const REASON_SKILLS_PROPOSE: &str = "skills_propose";
const REASON_ROOMS_POST: &str = "rooms_post";
const REASON_COMPUTER_WRITE: &str = "computer_write";
const REASON_VM_HOME_WRITE: &str = "vm_home_write";
const REASON_PLAN_READ: &str = "plan_read";
const REASON_PLAN_WRITE: &str = "plan_write";
const REASON_MEMORY_SEARCH: &str = "memory_search";
const REASON_ASK_USER_ASK: &str = "ask_user_ask";
const REASON_WORK_ITEM_READ: &str = "work_item_read";
const REASON_WORK_ITEM_WRITE: &str = "work_item_write";

/// Judge-skip reason: READ on files/computer/routines/rooms/skills/secrets or reversible write on
/// computer, secrets, a files write or edit of a `~/` home path, or `rooms@1:post` on rooms
/// (exact match). A READ on rooms skips the judge
/// only for the read-only actions: a READ-risk `rooms@1:post` is a caller's risk mismatch, and it
/// falls through to the judge instead of taking this skip. A READ or a reversible write on plan
/// skips the judge only for one of the accepted plan actions (exact match). A READ on memory skips
/// the judge only for `memory@1:search` (exact match). A reversible write on ask-user skips the
/// judge only for `ask_user@1:ask` (exact match): it appends a question to the user's own thread.
/// A READ on work-item skips the judge only for `work_item@1:show` and `work_item@1:list`, a
/// reversible write only for the other five accepted `work_item@1:` actions (exact match).
pub(super) fn sandbox_allow_reason(ctx: &EvalCtx<'_>) -> Option<&'static str> {
    match (ctx.risk, ctx.destination) {
        (RiskClass::Read, INTERNAL_COMPUTER_DESTINATION) => Some(REASON_COMPUTER_READ),
        (RiskClass::Read, INTERNAL_FILES_DESTINATION) => Some(REASON_FILES_READ),
        (RiskClass::Read, INTERNAL_ROUTINES_DESTINATION) => Some(REASON_ROUTINES_READ),
        (RiskClass::Read, INTERNAL_ROOMS_DESTINATION) if ctx.tool_ref != ROOMS_POST_TOOL_REF => {
            Some(REASON_ROOMS_READ)
        }
        (RiskClass::Read, INTERNAL_SKILLS_DESTINATION) => Some(REASON_SKILLS_READ),
        (RiskClass::Read, INTERNAL_SECRETS_DESTINATION) => Some(REASON_SECRETS_READ),
        (RiskClass::WriteReversible, INTERNAL_SECRETS_DESTINATION) => Some(REASON_SECRETS_REQUEST),
        (RiskClass::WriteReversible, INTERNAL_SKILLS_DESTINATION) => Some(REASON_SKILLS_PROPOSE),
        (RiskClass::WriteReversible, INTERNAL_ROOMS_DESTINATION)
            if ctx.tool_ref == ROOMS_POST_TOOL_REF =>
        {
            Some(REASON_ROOMS_POST)
        }
        (RiskClass::WriteReversible, INTERNAL_COMPUTER_DESTINATION) => Some(REASON_COMPUTER_WRITE),
        (RiskClass::WriteReversible, INTERNAL_FILES_DESTINATION)
            if writes_vm_home(ctx.tool_ref, ctx.arguments) =>
        {
            Some(REASON_VM_HOME_WRITE)
        }
        (RiskClass::Read, INTERNAL_PLAN_DESTINATION) if is_plan_action(ctx.tool_ref) => {
            Some(REASON_PLAN_READ)
        }
        (RiskClass::WriteReversible, INTERNAL_PLAN_DESTINATION) if is_plan_action(ctx.tool_ref) => {
            Some(REASON_PLAN_WRITE)
        }
        (RiskClass::Read, INTERNAL_MEMORY_DESTINATION) if ctx.tool_ref == MEMORY_SEARCH_REF => {
            Some(REASON_MEMORY_SEARCH)
        }
        (RiskClass::WriteReversible, INTERNAL_ASK_USER_DESTINATION)
            if ctx.tool_ref == ASK_USER_ASK_REF =>
        {
            Some(REASON_ASK_USER_ASK)
        }
        (RiskClass::Read, INTERNAL_WORK_ITEM_DESTINATION) if is_work_item_read(ctx.tool_ref) => {
            Some(REASON_WORK_ITEM_READ)
        }
        (RiskClass::WriteReversible, INTERNAL_WORK_ITEM_DESTINATION)
            if is_work_item_write(ctx.tool_ref) =>
        {
            Some(REASON_WORK_ITEM_WRITE)
        }
        _ => None,
    }
}

/// Whether the action targets its own tool's `internal:` destination legitimately: `files@`
/// on `internal:files`, `computer@` on `internal:computer`, `routines@` on `internal:routines`,
/// `skills@` on `internal:skills`, `secrets@` on `internal:secrets`, an accepted rooms action
/// (`rooms@1:list`, `rooms@1:read`, `rooms@1:post`) on `internal:rooms` or an accepted plan action
/// (one of the 14 `plan@1:` refs) on `internal:plan`, `memory@1:search` on `internal:memory`, or
/// `ask_user@1:ask` on `internal:ask_user`, or an accepted work-item action (one of the 7
/// `work_item@1:` refs) on `internal:work_item`, with allowed domains exactly that destination.
/// Any other `internal:*` destination, pairing, rooms action, plan action, memory action,
/// ask-user action or work-item action or version is invalid.
pub(super) fn is_internal_runtime(ctx: &EvalCtx<'_>) -> bool {
    let expected = if is_files_tool(ctx.tool_ref) {
        INTERNAL_FILES_DESTINATION
    } else if is_computer_tool(ctx.tool_ref) {
        INTERNAL_COMPUTER_DESTINATION
    } else if is_routines_tool(ctx.tool_ref) {
        INTERNAL_ROUTINES_DESTINATION
    } else if is_skills_tool(ctx.tool_ref) {
        INTERNAL_SKILLS_DESTINATION
    } else if is_rooms_tool(ctx.tool_ref) {
        if !is_rooms_action(ctx.tool_ref) {
            return false;
        }
        INTERNAL_ROOMS_DESTINATION
    } else if is_secrets_tool(ctx.tool_ref) {
        INTERNAL_SECRETS_DESTINATION
    } else if is_plan_tool(ctx.tool_ref) {
        if !is_plan_action(ctx.tool_ref) {
            return false;
        }
        INTERNAL_PLAN_DESTINATION
    } else if is_memory_tool(ctx.tool_ref) {
        if ctx.tool_ref != MEMORY_SEARCH_REF {
            return false;
        }
        INTERNAL_MEMORY_DESTINATION
    } else if is_ask_user_tool(ctx.tool_ref) {
        if ctx.tool_ref != ASK_USER_ASK_REF {
            return false;
        }
        INTERNAL_ASK_USER_DESTINATION
    } else if is_work_item_tool(ctx.tool_ref) {
        if !is_work_item_action(ctx.tool_ref) {
            return false;
        }
        INTERNAL_WORK_ITEM_DESTINATION
    } else {
        return false;
    };
    ctx.destination == expected && matches!(ctx.allowed_domains, [d] if d == expected)
}
