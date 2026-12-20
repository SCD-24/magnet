use serde_json::Value;

use super::tool_ref::parse_tool_ref;
use super::{Decision, STAGE_HARD};

pub const WORKSPACE_REFS: &[&str] = &[
    "files@1:read",
    "files@1:view",
    "files@1:list",
    "files@1:grep",
    "files@1:glob",
    FILES_WRITE_TOOL_REF,
    FILES_EDIT_TOOL_REF,
    FILES_DELETE_TOOL_REF,
    EXEC_TOOL_REF,
    RUN_JOB_TOOL_REF,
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

const PATH_CHECKED_REFS: &[&str] = &[
    FILES_WRITE_TOOL_REF,
    FILES_EDIT_TOOL_REF,
    FILES_DELETE_TOOL_REF,
];
const CWD_CHECKED_REFS: &[&str] = &[EXEC_TOOL_REF, RUN_JOB_TOOL_REF];
const CONFINED_TOOLS: &[&str] = &["files", "computer"];

const HOME_PREFIX: &str = "~/";
const MAX_SPAWN_REPO_LEN: usize = 1024;

const REASON_REFUSED: &str = "workspace_refused";
const REASON_OUTSIDE: &str = "workspace_outside";
const REASON_CWD_REQUIRED: &str = "workspace_cwd_required";
const REASON_SPAWN_SHARED: &str = "workspace_spawn_shared";

#[derive(Debug, Clone, Copy)]
pub struct Confined<'a> {
    pub folder: Option<&'a str>,
}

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

fn spawn_refusal(arguments: &Value) -> Option<&'static str> {
    let own_folder = match arguments.get("isolation") {
        Some(Value::String(isolation)) => isolation == "workspace",
        None | Some(Value::Null) => arguments.get("repo").is_some_and(Value::is_string),
        Some(_) => false,
    };
    (!own_folder).then_some(REASON_SPAWN_SHARED)
}

fn call_refusal(folder: Option<&str>, tool_ref: &str, arguments: &Value) -> Option<&'static str> {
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

#[must_use]
pub fn spawn_repo_ok(args: &Value) -> bool {
    args.get("repo")
        .is_none_or(|repo| repo.as_str().is_some_and(is_spawn_repo))
}

fn is_spawn_repo(repo: &str) -> bool {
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
