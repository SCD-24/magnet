//! Judge-skip reasons for sandbox actions: READ on files, computer, routines, skills or secrets,
//! reversible write on computer or secrets.

use super::{
    is_computer_tool, is_files_tool, is_routines_tool, is_secrets_tool, is_skills_tool, EvalCtx,
    RiskClass, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_ROUTINES_DESTINATION, INTERNAL_SECRETS_DESTINATION, INTERNAL_SKILLS_DESTINATION,
};

/// Reasons a sandbox READ or reversible write skips the judge (see `sandbox_allow_reason`).
const REASON_COMPUTER_READ: &str = "computer_read";
const REASON_FILES_READ: &str = "files_read";
const REASON_ROUTINES_READ: &str = "routines_read";
const REASON_SKILLS_READ: &str = "skills_read";
const REASON_SECRETS_READ: &str = "secrets_read";
const REASON_SECRETS_REQUEST: &str = "secrets_request";
const REASON_COMPUTER_WRITE: &str = "computer_write";

/// Judge-skip reason: READ on files/computer/routines/skills or reversible write on computer
/// (exact match).
pub(super) fn sandbox_allow_reason(ctx: &EvalCtx<'_>) -> Option<&'static str> {
    match (ctx.risk, ctx.destination) {
        (RiskClass::Read, INTERNAL_COMPUTER_DESTINATION) => Some(REASON_COMPUTER_READ),
        (RiskClass::Read, INTERNAL_FILES_DESTINATION) => Some(REASON_FILES_READ),
        (RiskClass::Read, INTERNAL_ROUTINES_DESTINATION) => Some(REASON_ROUTINES_READ),
        (RiskClass::Read, INTERNAL_SKILLS_DESTINATION) => Some(REASON_SKILLS_READ),
        (RiskClass::Read, INTERNAL_SECRETS_DESTINATION) => Some(REASON_SECRETS_READ),
        (RiskClass::WriteReversible, INTERNAL_SECRETS_DESTINATION) => Some(REASON_SECRETS_REQUEST),
        (RiskClass::WriteReversible, INTERNAL_COMPUTER_DESTINATION) => Some(REASON_COMPUTER_WRITE),
        _ => None,
    }
}

/// Whether the action targets its own tool's `internal:` destination legitimately: `files@`
/// on `internal:files`, `computer@` on `internal:computer`, `routines@` on `internal:routines`,
/// `skills@` on `internal:skills` or `secrets@` on `internal:secrets`, with allowed domains
/// exactly that destination. Any other `internal:*` destination or pairing is invalid.
pub(super) fn is_internal_runtime(ctx: &EvalCtx<'_>) -> bool {
    let expected = if is_files_tool(ctx.tool_ref) {
        INTERNAL_FILES_DESTINATION
    } else if is_computer_tool(ctx.tool_ref) {
        INTERNAL_COMPUTER_DESTINATION
    } else if is_routines_tool(ctx.tool_ref) {
        INTERNAL_ROUTINES_DESTINATION
    } else if is_skills_tool(ctx.tool_ref) {
        INTERNAL_SKILLS_DESTINATION
    } else if is_secrets_tool(ctx.tool_ref) {
        INTERNAL_SECRETS_DESTINATION
    } else {
        return false;
    };
    ctx.destination == expected && matches!(ctx.allowed_domains, [d] if d == expected)
}
