//! The working folder of a sub-agent. A sub-agent whose row has isolation `workspace` runs as its
//! parent's Linux user, so nothing in the VM keeps it out of its parent's files. Of the `files` and
//! `computer` tools it may therefore call only [`WORKSPACE_REFS`], each with a path or cwd inside
//! its folder where it has one, and it spawns only sub-agents that get a folder of their own.
//! The rule narrows the sub-agent's ceiling; it never allows what any other stage refuses.
//! Also the one rule of a spawn's `repo` ([`spawn_repo_ok`]).

use serde_json::Value;

use super::tool_ref::parse_tool_ref;
use super::{Decision, STAGE_HARD};

/// The only `files` and `computer` tool refs a confined sub-agent may call, version pinned.
/// Every other action or version of those two tools is refused, one added later included.
pub const WORKSPACE_REFS: &[&str] = &[
    // Read only, any path.
    "files@1:read",
    "files@1:view",
    "files@1:list",
    "files@1:grep",
    "files@1:glob",
    // The path is checked.
    FILES_WRITE_TOOL_REF,
    FILES_EDIT_TOOL_REF,
    FILES_DELETE_TOOL_REF,
    // The cwd is checked.
    EXEC_TOOL_REF,
    RUN_JOB_TOOL_REF,
    // Look only.
    "computer@1:screenshot",
    "computer@1:ui_tree",
    "computer@1:wait_for",
    "computer@1:list_programs",
    "computer@1:program_logs",
    "computer@1:list_wakes",
];

const FILES_WRITE_TOOL_REF: &str = "files@1:write";
const FILES_EDIT_TOOL_REF: &str = "files@1:edit";
const FILES_DELETE_TOOL_REF: &str = "files@1:delete";
const EXEC_TOOL_REF: &str = "computer@1:exec";
pub(crate) const RUN_JOB_TOOL_REF: &str = "computer@1:run_job";

/// The refs whose `path`, when it is a home path, must be inside the folder.
const PATH_CHECKED_REFS: &[&str] = &[
    FILES_WRITE_TOOL_REF,
    FILES_EDIT_TOOL_REF,
    FILES_DELETE_TOOL_REF,
];
/// The refs whose `cwd` must be inside the folder.
const CWD_CHECKED_REFS: &[&str] = &[EXEC_TOOL_REF, RUN_JOB_TOOL_REF];
/// The tool ids this rule limits. Other tools do not write the VM's files.
const CONFINED_TOOLS: &[&str] = &["files", "computer"];

/// Leading characters of a home path, and of a spawn's `repo`.
const HOME_PREFIX: &str = "~/";
/// Longest spawn `repo` in bytes, the leading `~/` included.
const MAX_SPAWN_REPO_LEN: usize = 1024;

/// Refusal: a `files` or `computer` ref outside [`WORKSPACE_REFS`].
const REASON_REFUSED: &str = "workspace_refused";
/// Refusal: a home write, edit or delete outside the folder.
const REASON_OUTSIDE: &str = "workspace_outside";
/// Refusal: an exec or `run_job` whose `cwd` is not a string inside the folder.
const REASON_CWD_REQUIRED: &str = "workspace_cwd_required";
/// Refusal: a spawn of a sub-agent that would share the files.
const REASON_SPAWN_SHARED: &str = "workspace_spawn_shared";

/// A sub-agent whose row has isolation `workspace`.
#[derive(Debug, Clone, Copy)]
pub struct Confined<'a> {
    /// Its stored working folder (`~/.sub-agents/<id>`); `None` while the folder is not recorded,
    /// and then nothing is inside.
    pub folder: Option<&'a str>,
}

/// The working-folder limits of a tool call or a spawn: `None` for a caller that is not confined
/// and for a call the rule lets pass, otherwise a BLOCK at stage `hard_rules`.
#[must_use]
pub fn workspace_check(
    confined: Option<Confined<'_>>,
    is_spawn: bool,
    tool_ref: &str,
    arguments: &Value,
) -> Option<Decision> {
    let confined = confined?;
    let reason = if is_spawn {
        spawn_refusal(arguments)
    } else {
        call_refusal(confined.folder, tool_ref, arguments)
    };
    reason.map(|reason| Decision::block(STAGE_HARD, reason))
}

/// Why a confined sub-agent may not make this spawn; `None` when the child gets a folder of its
/// own: `isolation` is the string `workspace`, or it is absent or null and `repo` is a string.
fn spawn_refusal(arguments: &Value) -> Option<&'static str> {
    let own_folder = match arguments.get("isolation") {
        Some(Value::String(isolation)) => isolation == "workspace",
        None | Some(Value::Null) => arguments.get("repo").is_some_and(Value::is_string),
        Some(_) => false,
    };
    (!own_folder).then_some(REASON_SPAWN_SHARED)
}

/// Why a confined sub-agent with `folder` may not make this tool call; `None` when it may, and for
/// every tool other than `files` and `computer`.
fn call_refusal(folder: Option<&str>, tool_ref: &str, arguments: &Value) -> Option<&'static str> {
    // A ref that does not parse could name any tool: a confined sub-agent may not make the call.
    let Some((tool, _, _)) = parse_tool_ref(tool_ref) else {
        return Some(REASON_REFUSED);
    };
    if !CONFINED_TOOLS.contains(&tool) {
        return None;
    }
    if !WORKSPACE_REFS.contains(&tool_ref) {
        return Some(REASON_REFUSED);
    }
    if PATH_CHECKED_REFS.contains(&tool_ref) {
        // A path that does not start with `~/` is a shared file, not a file of the VM.
        let home = arguments.get("path").and_then(Value::as_str);
        let home = home.filter(|path| path.starts_with(HOME_PREFIX));
        return home
            .filter(|path| !inside(folder, path))
            .map(|_| REASON_OUTSIDE);
    }
    if CWD_CHECKED_REFS.contains(&tool_ref) {
        let cwd = arguments.get("cwd").and_then(Value::as_str);
        let within = cwd.is_some_and(|cwd| inside(folder, cwd));
        return (!within).then_some(REASON_CWD_REQUIRED);
    }
    None
}

/// Whether `value` is inside `folder`: it equals the folder or starts with the folder and a `/`,
/// and has no `..` segment, no empty segment (`//`, a trailing `/`), no backslash and no control
/// character. Nothing is inside a folder that is not recorded (`None`) or is empty.
fn inside(folder: Option<&str>, value: &str) -> bool {
    let Some(folder) = folder.filter(|folder| !folder.is_empty()) else {
        return false;
    };
    let within = value
        .strip_prefix(folder)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    let bad = |c: char| c == '\\' || c.is_control();
    let clean = !value.contains(bad) && !value.split('/').any(|s| s.is_empty() || s == "..");
    within && clean
}

/// Whether a spawn's `repo` is acceptable: there is no `repo` key, or it is a string that follows
/// the one repo rule (`isSpawnRepo` of `packages/runtime-contracts/src/sub-agent.ts`, and the VM
/// daemon's `repo_rel`).
#[must_use]
pub fn spawn_repo_ok(args: &Value) -> bool {
    args.get("repo")
        .is_none_or(|repo| repo.as_str().is_some_and(is_spawn_repo))
}

/// The one repo rule: at most [`MAX_SPAWN_REPO_LEN`] bytes, `~/`, then one or more segments joined
/// by single `/`, none empty, `.` or `..` (so no `//` and no trailing `/`), with no backslash,
/// whitespace, control character, `:` or `,`.
fn is_spawn_repo(repo: &str) -> bool {
    // U+FEFF is whitespace to the contract's pattern and not to `char::is_whitespace`.
    let bad =
        |c: char| c.is_whitespace() || c.is_control() || matches!(c, '\\' | ':' | ',' | '\u{feff}');
    let segments_ok = |rel: &str| rel.split('/').all(|s| !matches!(s, "" | "." | ".."));
    repo.len() <= MAX_SPAWN_REPO_LEN
        && !repo.contains(bad)
        && repo.strip_prefix(HOME_PREFIX).is_some_and(segments_ok)
}

#[cfg(test)]
#[path = "workspace_tests.rs"]
mod tests;
