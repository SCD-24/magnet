pub const WORK_ITEM_PREFIX: &str = "work_item@";

pub const WORK_ITEM_DESTINATION: &str = "internal:work_item";

pub const WORK_ITEM_CREATE_REF: &str = "work_item@1:create";

pub const WORK_ITEM_SHOW_REF: &str = "work_item@1:show";

pub const WORK_ITEM_LIST_REF: &str = "work_item@1:list";

pub const WORK_ITEM_FACT_REF: &str = "work_item@1:fact";

pub const WORK_ITEM_STATE_REF: &str = "work_item@1:state";

pub const WORK_ITEM_HANDOFF_REF: &str = "work_item@1:handoff";

pub const WORK_ITEM_UPDATE_REF: &str = "work_item@1:update";

pub const WORK_ITEM_REFS: [&str; 7] = [
    WORK_ITEM_CREATE_REF,
    WORK_ITEM_SHOW_REF,
    WORK_ITEM_LIST_REF,
    WORK_ITEM_FACT_REF,
    WORK_ITEM_STATE_REF,
    WORK_ITEM_HANDOFF_REF,
    WORK_ITEM_UPDATE_REF,
];

const READ_REFS: [&str; 2] = [WORK_ITEM_SHOW_REF, WORK_ITEM_LIST_REF];

#[must_use]
pub fn is_work_item_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(WORK_ITEM_PREFIX)
}

#[must_use]
pub fn is_work_item_action(tool_ref: &str) -> bool {
    WORK_ITEM_REFS.contains(&tool_ref)
}

#[must_use]
pub fn is_work_item_read(tool_ref: &str) -> bool {
    READ_REFS.contains(&tool_ref)
}

#[must_use]
pub fn is_work_item_write(tool_ref: &str) -> bool {
    is_work_item_action(tool_ref) && !is_work_item_read(tool_ref)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    is_work_item_action(tool_ref)
}

#[must_use]
pub fn shows_work_item_content(tool_ref: &str) -> bool {
    is_work_item_read(tool_ref)
}
