pub const ROOMS_TOOL_PREFIX: &str = "rooms@";

pub const INTERNAL_ROOMS_DESTINATION: &str = "internal:rooms";

pub const ROOMS_LIST_TOOL_REF: &str = "rooms@1:list";

pub const ROOMS_READ_TOOL_REF: &str = "rooms@1:read";

pub const ROOMS_POST_TOOL_REF: &str = "rooms@1:post";

#[must_use]
pub fn is_rooms_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(ROOMS_TOOL_PREFIX)
}

#[must_use]
pub fn is_rooms_action(tool_ref: &str) -> bool {
    matches!(
        tool_ref,
        ROOMS_LIST_TOOL_REF | ROOMS_READ_TOOL_REF | ROOMS_POST_TOOL_REF
    )
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_rooms_action(tool_ref)
}
