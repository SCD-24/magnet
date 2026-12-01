//! Built-in always-ask: actions that need the user's approval on every request, whatever the
//! user's rules, scope, grant, judge or sandbox exemptions say. A skip-all counts the call
//! approved, which satisfies them ([`super::switches`]); a proactive task is blocked, never asked.

use super::hard;
use super::mcp::is_mcp_tool;
use super::tool_ref::parse_tool_ref;
use super::{
    AgentMode, Decision, EvalCtx, RiskClass, COMPUTER_TOOL_PREFIX, STAGE_ALWAYS_ASK, STAGE_HARD,
    STAGE_MODE,
};
use serde_json::Value;

/// Canonical tool ref of the Debian package install action (runs as root in the agent's VM).
pub const INSTALL_PACKAGES_TOOL_REF: &str = "computer@1:install_packages";

/// Action name of [`INSTALL_PACKAGES_TOOL_REF`]; matched for any tool version.
const INSTALL_PACKAGES_ACTION: &str = "install_packages";

/// Action name of the computer tool's program start; matched for any tool version.
const START_PROGRAM_ACTION: &str = "start_program";

/// Action name of the computer tool's page read; matched for any tool version.
const READ_PAGE_ACTION: &str = "read_page";

/// Action names of the computer tool's shell commands; matched for any tool version.
const SHELL_ACTIONS: [&str; 2] = ["exec", "run_job"];

/// Arguments of a shell command that can name a folder: the command line and its working folder.
const SHELL_PATH_ARGS: [&str; 2] = ["command", "cwd"];

/// Lower-case path fragments that name the agent's signed-in browser profile (see
/// `agent-vm/open-browser`, and the other Chromium family folders under `.config`). A shell
/// command that names one is a signed-in read by another route (#860 F1).
const BROWSER_PROFILE_MARKS: [&str; 3] = [
    "chromium-profile",
    ".config/chromium",
    ".config/google-chrome",
];

/// Lower-case words of a shell command that drive the desktop's mouse and keyboard (#860 F2).
const DESKTOP_INPUT_SHELL_WORDS: [&str; 4] = ["xdotool", "ydotool", "xte", "wmctrl"];

/// Lower-case starts of a command-line flag that lets a program be driven from outside (#860 F2).
const DESKTOP_INPUT_SHELL_FLAGS: [&str; 2] = ["--remote-debugging", "--auto-open-devtools"];

/// Reason code of the block on a signed-in page read of an unattended task.
const REASON_UNATTENDED_LOGIN_READ: &str = "unattended_login_read";

/// Reason code of a built-in always-ask ASK.
const REASON_ALWAYS_ASK_BUILTIN: &str = "always_ask_builtin";

/// Reason code of the always-ask ASK on a routine create in an unattended run (#544).
pub const REASON_ALWAYS_ASK_ROUTINE_CREATE: &str = "always_ask_unattended_routine_create";

/// Reason code of the always-ask ASK on an irreversible or spending MCP tool call.
const REASON_ALWAYS_ASK_CONNECTOR: &str = "always_ask_connector";

/// Reason code of a proactive-mode block (same as the mode stage's write block).
const REASON_PROACTIVE_WRITE: &str = "proactive_write_blocked";

/// Whether `tool_ref` is the computer tool's `install_packages` action, at any version.
#[must_use]
pub fn is_install_packages(tool_ref: &str) -> bool {
    tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == INSTALL_PACKAGES_ACTION)
}

/// Whether the call is the computer tool's `start_program` with `desktop` set to boolean true.
pub(crate) fn is_desktop_start_program(tool_ref: &str, arguments: &Value) -> bool {
    let is_start = tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == START_PROGRAM_ACTION);
    is_start && arguments.pointer("/desktop").and_then(Value::as_bool) == Some(true)
}

/// Whether the call is the computer tool's `read_page` that may use the signed-in browser profile:
/// `use_login` is present and anything but boolean false, so a string or number never bypasses it.
pub(crate) fn is_login_read_page(tool_ref: &str, arguments: &Value) -> bool {
    let is_read = tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == READ_PAGE_ACTION);
    is_read
        && arguments
            .pointer("/use_login")
            .is_some_and(|v| v.as_bool() != Some(false))
}

/// Whether the call is a computer `exec` or `run_job` whose command or working folder names the
/// signed-in browser profile. The text is lower-cased and loses `\`, `'` and `"` first, so
/// `chromium\-profile` and `chro""mium-profile` still match. This is a text match, not a
/// boundary: a command that builds the path (a glob, a variable, an encoded string) is not seen.
/// The boundary is the profile's owner (#860 F1 follow-up in the PR notes).
pub(crate) fn is_browser_profile_shell(tool_ref: &str, arguments: &Value) -> bool {
    let is_shell = tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| SHELL_ACTIONS.contains(&action));
    is_shell
        && SHELL_PATH_ARGS.iter().any(|key| {
            arguments
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(names_browser_profile)
        })
}

fn names_browser_profile(text: &str) -> bool {
    let text: String = text
        .chars()
        .filter(|c| !matches!(c, '\\' | '\'' | '"'))
        .flat_map(char::to_lowercase)
        .collect();
    BROWSER_PROFILE_MARKS.iter().any(|mark| text.contains(mark))
}

/// Whether the call is a computer `exec` or `run_job` whose command names a tool that drives the
/// desktop (`xdotool`, `ydotool`, `xte`, `wmctrl`) or passes a browser debugging flag. The text
/// is lower-cased and loses `\`, `'` and `"` first, then split into words, so `xte` does not
/// match `text` and `xdo""tool` still matches. A text match, not a boundary: a command that
/// builds the name (a variable, an encoded string, a script written first) is not seen (#860 F2).
pub(crate) fn is_desktop_input_shell(tool_ref: &str, arguments: &Value) -> bool {
    let is_shell = tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| SHELL_ACTIONS.contains(&action));
    is_shell
        && arguments
            .get("command")
            .and_then(Value::as_str)
            .is_some_and(names_desktop_input_tool)
}

fn names_desktop_input_tool(text: &str) -> bool {
    let text: String = text
        .chars()
        .filter(|c| !matches!(c, '\\' | '\'' | '"'))
        .flat_map(char::to_lowercase)
        .collect();
    text.split(|c: char| !(c.is_alphanumeric() || matches!(c, '-' | '_' | '.')))
        .any(|word| {
            DESKTOP_INPUT_SHELL_WORDS.contains(&word)
                || DESKTOP_INPUT_SHELL_FLAGS
                    .iter()
                    .any(|f| word.starts_with(f))
        })
}

/// Whether `tool_ref` is the routines tool's `create` action, at any version.
pub(crate) fn is_routine_create(tool_ref: &str) -> bool {
    parse_tool_ref(tool_ref)
        .is_some_and(|(tool_id, _version, action)| tool_id == "routines" && action == "create")
}

/// The reason code of the built-in always-ask `ctx` hits, if any, besides a desktop program start.
fn builtin_reason(ctx: &EvalCtx<'_>) -> Option<&'static str> {
    if is_install_packages(ctx.tool_ref) {
        return Some(REASON_ALWAYS_ASK_BUILTIN);
    }
    // A routine is future unattended work: nobody present may create one without a human's yes.
    // Resume of an existing routine is not an always-ask: the user enabled it before.
    if ctx.unattended && is_routine_create(ctx.tool_ref) {
        return Some(REASON_ALWAYS_ASK_ROUTINE_CREATE);
    }
    let irreversible = matches!(ctx.risk, RiskClass::WriteIrreversible | RiskClass::Spend);
    (is_mcp_tool(ctx.tool_ref) && irreversible).then_some(REASON_ALWAYS_ASK_CONNECTOR)
}

/// Stage 1: a built-in always-ask action asks unless the request carries its approval. A
/// proactive task is blocked first, so it can never open an approval for the action. An MCP tool
/// call classed write-irreversible or spend is one; its other classes are not.
pub(super) fn always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    ask_unless_approved(ctx, builtin_reason(ctx)?)
}

/// Stage 1 for a desktop program start or a signed-in page read, run before the other always-asks.
/// An unattended `exec` or `run_job` that names the browser profile is blocked like a signed-in read.
/// A restart continuation of the recorded desktop program skips the start's
/// ([`super::hard::restart_desktop_lifted`]). A signed-in page read is blocked for an unattended
/// or proactive task and asks otherwise.
pub(super) fn desktop_always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if is_login_read_page(ctx.tool_ref, ctx.arguments) {
        return login_read_ask(ctx);
    }
    // Attended, the user is there: only an unattended run is held off the desktop and the profile.
    if ctx.unattended && is_browser_profile_shell(ctx.tool_ref, ctx.arguments) {
        return Some(Decision::block(STAGE_HARD, REASON_UNATTENDED_LOGIN_READ));
    }
    if !is_desktop_start_program(ctx.tool_ref, ctx.arguments) || hard::restart_desktop_lifted(ctx) {
        return None;
    }
    ask_unless_approved(ctx, REASON_ALWAYS_ASK_BUILTIN)
}

fn login_read_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if ctx.unattended {
        return Some(Decision::block(STAGE_HARD, REASON_UNATTENDED_LOGIN_READ));
    }
    ask_unless_approved(ctx, REASON_ALWAYS_ASK_BUILTIN)
}

fn ask_unless_approved(ctx: &EvalCtx<'_>, reason: &str) -> Option<Decision> {
    if ctx.mode == AgentMode::Proactive {
        return Some(Decision::block(STAGE_MODE, REASON_PROACTIVE_WRITE));
    }
    (!ctx.approved).then(|| Decision::ask(STAGE_ALWAYS_ASK, reason))
}

/// The mode stage: a proactive task may only read.
pub(super) fn mode_check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    (ctx.mode == AgentMode::Proactive && ctx.risk != RiskClass::Read)
        .then(|| Decision::block(STAGE_MODE, REASON_PROACTIVE_WRITE))
}
