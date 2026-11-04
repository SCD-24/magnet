//! The `rooms` tool: the agent worker executes its actions (list, read, post) against the room store.

/// Tool-ref prefix of the rooms tool: its actions read the agent's rooms.
pub const ROOMS_TOOL_PREFIX: &str = "rooms@";

/// The only `internal:` destination of the rooms tool: the agent worker's room store.
pub const INTERNAL_ROOMS_DESTINATION: &str = "internal:rooms";

/// The list action, version pinned: a later version or action needs its own rules.
pub const ROOMS_LIST_TOOL_REF: &str = "rooms@1:list";

/// The read action, version pinned: a later version or action needs its own rules.
pub const ROOMS_READ_TOOL_REF: &str = "rooms@1:read";

/// The post action, version pinned: it posts a message as the agent to a room everyone in the room
/// sees. Its risk class is `WriteReversible`, so only it may skip the judge as a rooms write.
pub const ROOMS_POST_TOOL_REF: &str = "rooms@1:post";

/// Whether `tool_ref` names a rooms action.
#[must_use]
pub fn is_rooms_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(ROOMS_TOOL_PREFIX)
}

/// Whether `tool_ref` is one of the rooms actions the guard accepts (exact match).
#[must_use]
pub fn is_rooms_action(tool_ref: &str) -> bool {
    matches!(
        tool_ref,
        ROOMS_LIST_TOOL_REF | ROOMS_READ_TOOL_REF | ROOMS_POST_TOOL_REF
    )
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (an accepted rooms action):
/// the guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_rooms_action(tool_ref)
}
