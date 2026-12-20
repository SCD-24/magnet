pub const SECRETS_TOOL_PREFIX: &str = "secrets@";

pub const INTERNAL_SECRETS_DESTINATION: &str = "internal:secrets";

#[must_use]
pub fn is_secrets_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(SECRETS_TOOL_PREFIX)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_secrets_tool(tool_ref) && !super::secrets_send::is_secrets_send(tool_ref)
}
