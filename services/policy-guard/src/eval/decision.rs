pub const DECISION_PREFIX: &str = "decision@";

pub const DECISION_DESTINATION: &str = "internal:decision";

pub const DECISION_RECORD_REF: &str = "decision@1:record";

#[must_use]
pub fn is_decision_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(DECISION_PREFIX)
}

#[must_use]
pub fn is_decision_action(tool_ref: &str) -> bool {
    tool_ref == DECISION_RECORD_REF
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_decision_action(tool_ref)
}
