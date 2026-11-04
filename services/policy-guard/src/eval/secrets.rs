//! The `secrets` tool: the agent worker executes it, creating pending secret requests the user fills.

/// Tool-ref prefix of the secrets tool: its actions request and list the agent's own secrets.
pub const SECRETS_TOOL_PREFIX: &str = "secrets@";

/// The only `internal:` destination of the secrets tool: the agent worker's secret store.
pub const INTERNAL_SECRETS_DESTINATION: &str = "internal:secrets";

/// Whether `tool_ref` names a secrets action.
#[must_use]
pub fn is_secrets_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(SECRETS_TOOL_PREFIX)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (a secrets action): the
/// guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_secrets_tool(tool_ref)
}
