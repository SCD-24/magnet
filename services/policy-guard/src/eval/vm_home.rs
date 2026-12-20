use serde_json::Value;

const HOME_PREFIX: &str = "~/";

const FILES_READ_TOOL_REF: &str = "files@1:read";
const FILES_LIST_TOOL_REF: &str = "files@1:list";
const FILES_GREP_TOOL_REF: &str = "files@1:grep";
const FILES_GLOB_TOOL_REF: &str = "files@1:glob";
const FILES_WRITE_TOOL_REF: &str = "files@1:write";
const FILES_EDIT_TOOL_REF: &str = "files@1:edit";
const FILES_DELETE_TOOL_REF: &str = "files@1:delete";

pub(super) fn is_vm_home(tool_ref: &str, arguments: &Value) -> bool {
    let arg = match tool_ref {
        FILES_READ_TOOL_REF
        | FILES_GREP_TOOL_REF
        | FILES_GLOB_TOOL_REF
        | FILES_WRITE_TOOL_REF
        | FILES_EDIT_TOOL_REF
        | FILES_DELETE_TOOL_REF => "path",
        FILES_LIST_TOOL_REF => "prefix",
        _ => return false,
    };
    arguments
        .get(arg)
        .and_then(Value::as_str)
        .is_some_and(|v| v.starts_with(HOME_PREFIX))
}

pub(super) fn shows_vm_home_content(tool_ref: &str, arguments: &Value) -> bool {
    let silent = matches!(tool_ref, FILES_WRITE_TOOL_REF | FILES_DELETE_TOOL_REF);
    !silent && is_vm_home(tool_ref, arguments)
}

pub(super) fn writes_vm_home(tool_ref: &str, arguments: &Value) -> bool {
    matches!(tool_ref, FILES_WRITE_TOOL_REF | FILES_EDIT_TOOL_REF)
        && is_vm_home(tool_ref, arguments)
}
