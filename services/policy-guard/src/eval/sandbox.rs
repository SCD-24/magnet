//! Judge-skip reasons for sandbox actions: READ on files or computer, reversible write on computer.

use super::{
    EvalCtx, RiskClass, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_ROUTINES_DESTINATION,
};

/// Reasons a sandbox READ or reversible write skips the judge (see `sandbox_allow_reason`).
const REASON_COMPUTER_READ: &str = "computer_read";
const REASON_FILES_READ: &str = "files_read";
const REASON_ROUTINES_READ: &str = "routines_read";
const REASON_COMPUTER_WRITE: &str = "computer_write";

/// Judge-skip reason: READ on files/computer or reversible write on computer (exact match).
pub(super) fn sandbox_allow_reason(ctx: &EvalCtx<'_>) -> Option<&'static str> {
    match (ctx.risk, ctx.destination) {
        (RiskClass::Read, INTERNAL_COMPUTER_DESTINATION) => Some(REASON_COMPUTER_READ),
        (RiskClass::Read, INTERNAL_FILES_DESTINATION) => Some(REASON_FILES_READ),
        (RiskClass::Read, INTERNAL_ROUTINES_DESTINATION) => Some(REASON_ROUTINES_READ),
        (RiskClass::WriteReversible, INTERNAL_COMPUTER_DESTINATION) => Some(REASON_COMPUTER_WRITE),
        _ => None,
    }
}
