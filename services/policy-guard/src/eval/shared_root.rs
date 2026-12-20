use serde_json::Value;

const FILES_READ_TOOL_REF: &str = "files@1:read";
const FILES_LIST_TOOL_REF: &str = "files@1:list";
const FILES_GREP_TOOL_REF: &str = "files@1:grep";
const FILES_GLOB_TOOL_REF: &str = "files@1:glob";
const FILES_EDIT_TOOL_REF: &str = "files@1:edit";

pub(super) fn reads_shared_root(tool_ref: &str, arguments: &Value) -> bool {
    let arg = match tool_ref {
        FILES_READ_TOOL_REF | FILES_GREP_TOOL_REF | FILES_GLOB_TOOL_REF | FILES_EDIT_TOOL_REF => {
            "path"
        }
        FILES_LIST_TOOL_REF => "prefix",
        _ => return false,
    };
    arguments
        .get(arg)
        .and_then(Value::as_str)
        .is_some_and(|v| v.starts_with('/'))
}
