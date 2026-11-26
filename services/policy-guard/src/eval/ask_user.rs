//! The `ask_user` tool: the agent worker executes its one action (ask) itself after an ALLOW. It
//! only appends a `question.asked` event to the user's own thread; nothing leaves the platform.

/// Tool-ref prefix of the ask-user tool: its action asks the agent's user a question.
pub const ASK_USER_PREFIX: &str = "ask_user@";

/// The only `internal:` destination of the ask-user tool: the user's own thread.
pub const ASK_USER_DESTINATION: &str = "internal:ask_user";

/// The ask action, version pinned: a later version or action needs its own rules. Its risk class is
/// `WriteReversible`, so only it may skip the judge as an ask-user write.
pub const ASK_USER_ASK_REF: &str = "ask_user@1:ask";

/// Whether `tool_ref` names an ask-user action.
#[must_use]
pub fn is_ask_user_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(ASK_USER_PREFIX)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (exactly the ask action):
/// the guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    tool_ref == ASK_USER_ASK_REF
}
