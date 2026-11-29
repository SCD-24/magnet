//! The `work_item` tool: the agent worker executes its actions itself after an ALLOW, through the
//! work-item store's `SECURITY DEFINER` functions (ADR 0003). The Guard only matches the exact
//! refs; the store's functions enforce who may change which item.

/// Tool-ref prefix of the work-item tool: its actions work on the user's work items.
pub const WORK_ITEM_PREFIX: &str = "work_item@";

/// The only `internal:` destination of the work-item tool: the agent worker's work-item store.
pub const WORK_ITEM_DESTINATION: &str = "internal:work_item";

/// The create action, version pinned: it opens an item. A reversible write.
pub const WORK_ITEM_CREATE_REF: &str = "work_item@1:create";

/// The show action, version pinned: it reads one item. A READ.
pub const WORK_ITEM_SHOW_REF: &str = "work_item@1:show";

/// The list action, version pinned: it lists items. A READ.
pub const WORK_ITEM_LIST_REF: &str = "work_item@1:list";

/// The fact action, version pinned: it records a fact on an item. A reversible write.
pub const WORK_ITEM_FACT_REF: &str = "work_item@1:fact";

/// The state action, version pinned: it moves an item to another state. A reversible write.
pub const WORK_ITEM_STATE_REF: &str = "work_item@1:state";

/// The handoff action, version pinned: it hands an item to another agent. A reversible write.
pub const WORK_ITEM_HANDOFF_REF: &str = "work_item@1:handoff";

/// The update action, version pinned: it changes an item's title or ref. A reversible write.
pub const WORK_ITEM_UPDATE_REF: &str = "work_item@1:update";

/// Every work-item action the guard accepts; a later version or another action needs its own rules.
pub const WORK_ITEM_REFS: [&str; 7] = [
    WORK_ITEM_CREATE_REF,
    WORK_ITEM_SHOW_REF,
    WORK_ITEM_LIST_REF,
    WORK_ITEM_FACT_REF,
    WORK_ITEM_STATE_REF,
    WORK_ITEM_HANDOFF_REF,
    WORK_ITEM_UPDATE_REF,
];

/// The READ actions: they show stored item content to the model.
const READ_REFS: [&str; 2] = [WORK_ITEM_SHOW_REF, WORK_ITEM_LIST_REF];

/// Whether `tool_ref` names a work-item action.
#[must_use]
pub fn is_work_item_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(WORK_ITEM_PREFIX)
}

/// Whether `tool_ref` is one of the work-item actions the guard accepts (exact match).
#[must_use]
pub fn is_work_item_action(tool_ref: &str) -> bool {
    WORK_ITEM_REFS.contains(&tool_ref)
}

/// Whether `tool_ref` is an accepted work-item READ (`work_item@1:show` or `work_item@1:list`).
#[must_use]
pub fn is_work_item_read(tool_ref: &str) -> bool {
    READ_REFS.contains(&tool_ref)
}

/// Whether `tool_ref` is an accepted work-item write: an accepted action that is not a READ.
#[must_use]
pub fn is_work_item_write(tool_ref: &str) -> bool {
    is_work_item_action(tool_ref) && !is_work_item_read(tool_ref)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (an accepted work-item
/// action): the guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_work_item_action(tool_ref)
}

/// Whether the call's result shows stored item content to the model: `work_item@1:show` and
/// `work_item@1:list`. Item text is written by agents, possibly tainted ones, so it counts as
/// outside content as a plan show does.
#[must_use]
pub fn shows_work_item_content(tool_ref: &str) -> bool {
    is_work_item_read(tool_ref)
}
