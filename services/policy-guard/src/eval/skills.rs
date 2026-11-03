//! The `skills` tool: the agent worker executes it, reading a skill's instructions from the user's data.

/// Tool-ref prefix of the skills tool: its actions read the agent's own skills.
pub const SKILLS_TOOL_PREFIX: &str = "skills@";

/// The only `internal:` destination of the skills tool: the agent worker's skill store.
pub const INTERNAL_SKILLS_DESTINATION: &str = "internal:skills";

/// Whether `tool_ref` names a skills action.
#[must_use]
pub fn is_skills_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(SKILLS_TOOL_PREFIX)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (a skills action): the
/// guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_skills_tool(tool_ref)
}
