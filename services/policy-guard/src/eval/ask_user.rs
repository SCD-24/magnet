pub const ASK_USER_PREFIX: &str = "ask_user@";

pub const ASK_USER_DESTINATION: &str = "internal:ask_user";

pub const ASK_USER_ASK_REF: &str = "ask_user@1:ask";

#[must_use]
pub fn is_ask_user_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(ASK_USER_PREFIX)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    tool_ref == ASK_USER_ASK_REF
}
