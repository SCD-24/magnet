pub const SKILLS_TOOL_PREFIX: &str = "skills@";

pub const INTERNAL_SKILLS_DESTINATION: &str = "internal:skills";

#[must_use]
pub fn is_skills_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(SKILLS_TOOL_PREFIX)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_skills_tool(tool_ref)
}
