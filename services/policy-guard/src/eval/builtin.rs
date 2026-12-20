use super::hard;
use super::mcp::is_mcp_tool;
use super::tool_ref::parse_tool_ref;
use super::{
    AgentMode, Decision, EvalCtx, RiskClass, COMPUTER_TOOL_PREFIX, STAGE_ALWAYS_ASK, STAGE_HARD,
    STAGE_MODE,
};
use serde_json::Value;

pub const INSTALL_PACKAGES_TOOL_REF: &str = "computer@1:install_packages";

const INSTALL_PACKAGES_ACTION: &str = "install_packages";

const START_PROGRAM_ACTION: &str = "start_program";

const READ_PAGE_ACTION: &str = "read_page";

const SHELL_ACTIONS: [&str; 2] = ["exec", "run_job"];

const SHELL_PATH_ARGS: [&str; 2] = ["command", "cwd"];

const BROWSER_PROFILE_MARKS: [&str; 3] = [
    "chromium-profile",
    ".config/chromium",
    ".config/google-chrome",
];

const DESKTOP_INPUT_SHELL_WORDS: [&str; 4] = ["xdotool", "ydotool", "xte", "wmctrl"];

const DESKTOP_INPUT_SHELL_FLAGS: [&str; 2] = ["--remote-debugging", "--auto-open-devtools"];

const REASON_UNATTENDED_LOGIN_READ: &str = "unattended_login_read";

const REASON_ALWAYS_ASK_BUILTIN: &str = "always_ask_builtin";

pub const REASON_ALWAYS_ASK_ROUTINE_CREATE: &str = "always_ask_unattended_routine_create";

const REASON_ALWAYS_ASK_CONNECTOR: &str = "always_ask_connector";

const REASON_PROACTIVE_WRITE: &str = "proactive_write_blocked";

#[must_use]
pub fn is_install_packages(tool_ref: &str) -> bool {
    tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == INSTALL_PACKAGES_ACTION)
}

pub(crate) fn is_desktop_start_program(tool_ref: &str, arguments: &Value) -> bool {
    let is_start = tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == START_PROGRAM_ACTION);
    is_start && arguments.pointer("/desktop").and_then(Value::as_bool) == Some(true)
}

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

pub(crate) fn is_routine_create(tool_ref: &str) -> bool {
    parse_tool_ref(tool_ref)
        .is_some_and(|(tool_id, _version, action)| tool_id == "routines" && action == "create")
}

fn builtin_reason(ctx: &EvalCtx<'_>) -> Option<&'static str> {
    if is_install_packages(ctx.tool_ref) {
        return Some(REASON_ALWAYS_ASK_BUILTIN);
    }
    if ctx.unattended && is_routine_create(ctx.tool_ref) {
        return Some(REASON_ALWAYS_ASK_ROUTINE_CREATE);
    }
    let irreversible = matches!(ctx.risk, RiskClass::WriteIrreversible | RiskClass::Spend);
    (is_mcp_tool(ctx.tool_ref) && irreversible).then_some(REASON_ALWAYS_ASK_CONNECTOR)
}

pub(super) fn always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    ask_unless_approved(ctx, builtin_reason(ctx)?)
}

pub(super) fn desktop_always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if is_login_read_page(ctx.tool_ref, ctx.arguments) {
        return login_read_ask(ctx);
    }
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

pub(super) fn mode_check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    (ctx.mode == AgentMode::Proactive && ctx.risk != RiskClass::Read)
        .then(|| Decision::block(STAGE_MODE, REASON_PROACTIVE_WRITE))
}
