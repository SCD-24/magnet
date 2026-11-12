//! Which `files@1` calls bring the user's shared root into the task: other agents save web text
//! there, so a call naming it through a leading '/' is outside content, as the agent worker
//! taints it.

use serde_json::Value;

const FILES_READ_TOOL_REF: &str = "files@1:read";
const FILES_LIST_TOOL_REF: &str = "files@1:list";
const FILES_GREP_TOOL_REF: &str = "files@1:grep";
const FILES_GLOB_TOOL_REF: &str = "files@1:glob";
const FILES_EDIT_TOOL_REF: &str = "files@1:edit";

/// Whether a files read, grep, glob or edit names a path starting with '/', or a list names a
/// prefix starting with '/', the shared root other agents save web text to; a bare relative path
/// is the agent's own folder and is not tainted. An edit's result shows lines of the file.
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
