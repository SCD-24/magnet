//! The `routines` tool: the agent worker executes it against the routine store.

/// Tool-ref prefix of the routines tool: its actions manage the agent's own routines.
pub const ROUTINES_TOOL_PREFIX: &str = "routines@";

/// The only `internal:` destination of the routines tool: the agent worker's routine store.
pub const INTERNAL_ROUTINES_DESTINATION: &str = "internal:routines";

/// Whether `tool_ref` names a routines action.
#[must_use]
pub fn is_routines_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(ROUTINES_TOOL_PREFIX)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (a routines action): the
/// guard dispatches nothing for it and, unlike a computer or files action, mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_routines_tool(tool_ref)
}
