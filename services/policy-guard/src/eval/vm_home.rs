//! Which `files@1` calls work on the agent's home folder inside its VM: a path (list: prefix)
//! starting with `~/`. A home write or edit can run code (`~/.bashrc`, `.git/hooks`), so it
//! follows the computer write's taint rule, and a home result showing file content is outside
//! content, as the agent worker taints it.

use serde_json::Value;

/// Leading characters of a home path.
const HOME_PREFIX: &str = "~/";

const FILES_READ_TOOL_REF: &str = "files@1:read";
const FILES_LIST_TOOL_REF: &str = "files@1:list";
const FILES_GREP_TOOL_REF: &str = "files@1:grep";
const FILES_GLOB_TOOL_REF: &str = "files@1:glob";
const FILES_WRITE_TOOL_REF: &str = "files@1:write";
const FILES_EDIT_TOOL_REF: &str = "files@1:edit";
const FILES_DELETE_TOOL_REF: &str = "files@1:delete";

/// Whether a files read, grep, glob, write, edit or delete names a path starting with `~/`, or a
/// list names a prefix starting with `~/`. `view` and every other action are never home actions.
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

/// Whether a home action's result shows file content: a read, list, grep, glob or edit (an edit's
/// errors quote lines). A write or delete result shows none.
pub(super) fn shows_vm_home_content(tool_ref: &str, arguments: &Value) -> bool {
    let silent = matches!(tool_ref, FILES_WRITE_TOOL_REF | FILES_DELETE_TOOL_REF);
    !silent && is_vm_home(tool_ref, arguments)
}

/// Whether the call is a home write or edit: it skips the judge and takes the computer write's
/// taint rule. A home delete is not one: it stays an irreversible write.
pub(super) fn writes_vm_home(tool_ref: &str, arguments: &Value) -> bool {
    matches!(tool_ref, FILES_WRITE_TOOL_REF | FILES_EDIT_TOOL_REF)
        && is_vm_home(tool_ref, arguments)
}
