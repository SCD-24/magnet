pub const ROUTINES_TOOL_PREFIX: &str = "routines@";

pub const INTERNAL_ROUTINES_DESTINATION: &str = "internal:routines";

#[must_use]
pub fn is_routines_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(ROUTINES_TOOL_PREFIX)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_routines_tool(tool_ref)
}
