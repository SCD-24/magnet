//! Agent input: validation of the input kinds, the `xdotool` argv, and the `agent_input` entry.

use guard_proto::vmdaemon::v1::InstalledDeb;
use serde_json::Map;

use super::exec::EXEC_COMMAND_MAX_BYTES;
use super::programs::{self, StartProgram};
use super::session::{DesktopManager, MAX_DISPLAY};
use super::set_value::{self, SetValue};
use super::wait::{self, WaitFor};
use crate::displays::{UNIT_PREFIX, UNIT_SUFFIX, USER_PREFIX};
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::install;
use crate::shared::run_ok;
use token_verify::input::{
    is_control_free, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S, SCROLL_AMOUNT_MAX, SCROLL_AMOUNT_MIN,
};

/// Milliseconds `xdotool type` waits between characters.
const TYPE_DELAY_MS: &str = "5";
/// Milliseconds `xdotool click --repeat` waits between wheel notches.
const SCROLL_DELAY_MS: &str = "50";
/// Media type of `exec`, observation and `ui_tree` results (a `ui_tree` result is plain text).
pub const CONTENT_TYPE_JSON: &str = "application/json";

/// What one agent input returned.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InputOutput {
    /// Output of `exec`, `ui_tree` or `screenshot`, or the observation after an input.
    pub result: Vec<u8>,
    /// Media type of `result`.
    pub content_type: &'static str,
}

/// A validated agent input.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    /// One `xdotool` invocation with these arguments.
    Xdotool(Vec<String>),
    /// `sh -c <command>` as the agent, killed after `timeout_s` seconds.
    Exec { command: String, timeout_s: i64 },
    /// `sh -c <command>` as root, killed after `timeout_s` seconds.
    ExecRoot { command: String, timeout_s: i64 },
    /// The windows and accessibility tree of the agent's desktop.
    UiTree,
    /// A PNG of the agent's display.
    Screenshot,
    /// `apt-get install` of these validated package names, as root.
    Install(Vec<String>),
    /// Polls the accessibility tree and window titles for a text.
    WaitFor(WaitFor),
    /// Sets the value of the accessible at a point.
    SetValue(SetValue),
    /// Starts a background program.
    StartProgram(StartProgram),
}

pub(crate) use service_kit::mtls::is_ulid;

pub(super) fn validate_agent(agent_id: &str) -> Result<String, DesktopError> {
    if is_ulid(agent_id) {
        Ok(agent_id.to_ascii_lowercase())
    } else {
        Err(DesktopError::InvalidArgument(
            "agent_id must be a ULID".into(),
        ))
    }
}

/// Linux user of an agent: `agent-<ulid>` is exactly 32 characters, the `useradd` limit.
#[must_use]
pub fn user_name(lower_id: &str) -> String {
    format!("{USER_PREFIX}{lower_id}")
}

/// The agent id (uppercase ULID) behind a Linux user name made by [`user_name`]; `None` for any
/// other user.
#[must_use]
pub fn agent_id_of_user(user: &str) -> Option<String> {
    let id = user.strip_prefix(USER_PREFIX)?.to_ascii_uppercase();
    is_ulid(&id).then_some(id)
}

pub(super) fn service_name(lower_id: &str) -> String {
    format!("{UNIT_PREFIX}{lower_id}{UNIT_SUFFIX}")
}

// A dash in a slice name means nesting, so the slice avoids dashes in its leaf.
pub(super) fn slice_name(lower_id: &str) -> String {
    format!("magnet_agent_{lower_id}.slice")
}

pub(super) fn bad_input(m: &str) -> DesktopError {
    DesktopError::InvalidArgument(m.to_string())
}

pub(super) fn is_int(s: &str) -> bool {
    !s.is_empty() && s.len() <= 5 && s.chars().all(|c| c.is_ascii_digit())
}

fn is_button(s: &str) -> bool {
    matches!(s, "1" | "2" | "3")
}

/// Whether `combo` is a non-empty key combination of at most 64 letters, digits, `_` and `+`.
fn is_key_combo(combo: &str) -> bool {
    !combo.is_empty()
        && combo.len() <= 64
        && combo
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '+')
}

/// The `xdotool` argv for a click of button `b`, optionally at `x y`.
fn click_args(b: &str, at: &[&str]) -> Result<Vec<String>, DesktopError> {
    let argv: &[&str] = match at {
        [] => &["click", b],
        [x, y] if is_int(x) && is_int(y) => &["mousemove", x, y, "click", b],
        _ => return Err(bad_input("malformed input arguments")),
    };
    Ok(argv.iter().map(|s| (*s).to_string()).collect())
}

/// The notch count and optional point after a scroll direction: `[]`, `[amount]` or
/// `[amount, x, y]`.
fn scroll_extent<'a>(rest: &[&'a str]) -> Option<(i64, Option<(&'a str, &'a str)>)> {
    let amount = |s: &str| {
        let n = s.parse::<i64>().ok().filter(|_| is_int(s))?;
        (SCROLL_AMOUNT_MIN..=SCROLL_AMOUNT_MAX)
            .contains(&n)
            .then_some(n)
    };
    match rest {
        [] => Some((SCROLL_AMOUNT_MIN, None)),
        [n] => Some((amount(n)?, None)),
        [n, x, y] if is_int(x) && is_int(y) => Some((amount(n)?, Some((x, y)))),
        _ => None,
    }
}

/// The `xdotool` argv for a scroll (wheel buttons 4 to 7): `[direction]` is one notch at the
/// pointer, `[direction, amount]` that many, and `x y` after them moves the pointer there first.
fn scroll_args(dir: &str, rest: &[&str]) -> Result<Vec<String>, DesktopError> {
    let button = match dir {
        "up" => "4",
        "down" => "5",
        "left" => "6",
        "right" => "7",
        _ => return Err(bad_input("malformed input arguments")),
    };
    let (amount, at) = scroll_extent(rest).ok_or_else(|| bad_input("malformed input arguments"))?;
    let mut argv: Vec<String> = Vec::new();
    if let Some((x, y)) = at {
        argv.extend(["mousemove".into(), x.into(), y.into()]);
    }
    argv.push("click".into());
    if amount > SCROLL_AMOUNT_MIN {
        let repeat = amount.to_string();
        argv.extend(["--repeat", &repeat, "--delay", SCROLL_DELAY_MS].map(String::from));
    }
    argv.push(button.into());
    Ok(argv)
}

/// The byte length of the text an `xdotool type` argv types, or None for any other argv.
fn typed_text_len(cmd_args: &[String]) -> Option<usize> {
    let at = cmd_args.iter().position(|a| a == "xdotool")?;
    match &cmd_args[at + 1..] {
        [kind, .., text] if kind == "type" => Some(text.len()),
        _ => None,
    }
}

/// Replaces the typed text in a failure's command line with its length: the line is logged.
fn redact_typed_text(err: DesktopError, cmd: &Cmd, typed: Option<usize>) -> DesktopError {
    let (Some(len), DesktopError::CommandFailed { status, .. }) = (typed, &err) else {
        return err;
    };
    let mut shown = cmd.clone();
    if let Some(text) = shown.args.last_mut() {
        *text = format!("<{len} bytes>");
    }
    DesktopError::CommandFailed {
        cmd: shown.line(),
        status: *status,
    }
}

/// The `xdotool` argv for one input action; the action is validated, never interpreted by a
/// shell.
pub(super) fn xdotool_args(kind: &str, args: &[String]) -> Result<Vec<String>, DesktopError> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let words = |v: &[&str]| v.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    match (kind, a.as_slice()) {
        ("move", [x, y]) if is_int(x) && is_int(y) => Ok(words(&["mousemove", x, y])),
        ("click", [b, rest @ ..]) if is_button(b) => click_args(b, rest),
        ("scroll", [dir, rest @ ..]) => scroll_args(dir, rest),
        ("type", [text]) if !text.is_empty() && text.len() <= 4_096 => {
            Ok(words(&["type", "--delay", TYPE_DELAY_MS, "--", text]))
        }
        ("key", [combo]) if is_key_combo(combo) => Ok(words(&["key", "--", combo])),
        ("move" | "click" | "scroll" | "type" | "key", _) => {
            Err(bad_input("malformed input arguments"))
        }
        _ => Err(bad_input(
            "kind must be move, click, scroll, type, key, set_value, wait_for, exec, exec_root, \
             ui_tree, screenshot, install, start_program, list_programs, program_logs, \
             stop_program or keep_program_awake",
        )),
    }
}

/// The command and timeout of an `exec` or `exec_root`, or None when either is malformed.
fn exec_args(command: &str, timeout: &str) -> Option<(String, i64)> {
    let command_ok =
        !command.is_empty() && command.len() <= EXEC_COMMAND_MAX_BYTES && !command.contains('\0');
    let timeout_s = timeout
        .chars()
        .all(|c| c.is_ascii_digit())
        .then(|| timeout.parse::<i64>().ok())
        .flatten()
        .filter(|t| (EXEC_TIMEOUT_MIN_S..=EXEC_TIMEOUT_MAX_S).contains(t))?;
    command_ok.then(|| (command.to_string(), timeout_s))
}

/// Validates one agent input; the values are checked again here, never trusted from the token.
fn action_of(kind: &str, args: &[String]) -> Result<Action, DesktopError> {
    let malformed = || bad_input("malformed input arguments");
    match (kind, args) {
        ("exec", [command, timeout]) => exec_args(command, timeout)
            .map(|(command, timeout_s)| Action::Exec { command, timeout_s })
            .ok_or_else(malformed),
        ("exec_root", [command, timeout]) => exec_args(command, timeout)
            .map(|(command, timeout_s)| Action::ExecRoot { command, timeout_s })
            .ok_or_else(malformed),
        ("ui_tree", []) => Ok(Action::UiTree),
        ("screenshot", []) => Ok(Action::Screenshot),
        ("install", _) => install::parse(args).map(Action::Install),
        ("wait_for", _) => wait::parse(args).map(Action::WaitFor),
        ("set_value", _) => set_value::parse(args).map(Action::SetValue),
        ("start_program", _) => programs::parse_start(args).map(Action::StartProgram),
        ("exec" | "exec_root" | "ui_tree" | "screenshot", _) => Err(malformed()),
        _ => xdotool_args(kind, args).map(Action::Xdotool),
    }
}

impl DesktopManager {
    /// Records who holds the agent's input lock. Idempotent.
    ///
    /// # Panics
    /// Only if the gate mutex is poisoned.
    pub fn set_control(&self, agent_id: &str, held_by_user: bool) -> Result<(), DesktopError> {
        let id = validate_agent(agent_id)?;
        let mut held = self.held_by_user.lock().unwrap();
        if held_by_user {
            held.insert(id);
        } else {
            held.remove(&id);
        }
        Ok(())
    }

    /// Whether the user holds the agent's input lock.
    ///
    /// # Panics
    /// Only if the gate mutex is poisoned.
    pub fn is_held_by_user(&self, agent_id: &str) -> Result<bool, DesktopError> {
        let id = validate_agent(agent_id)?;
        Ok(self.held_by_user.lock().unwrap().contains(&id))
    }

    /// Performs one agent input action as the agent's user: `xdotool` for the input kinds,
    /// `sh -c` in a sandboxed unit for `exec` (as root, unsandboxed, for `exec_root`), and the `ui_tree` / `screenshot` / `wait_for` /
    /// `set_value` helpers on the agent's own display. Refused with [`DesktopError::ControlHeldByUser`], before anything
    /// runs, while the user holds the lock, and with [`DesktopError::DisplayMismatch`] unless
    /// `display` is the one [`Self::ensure`] recorded for the agent's running desktop. Only the
    /// exact kinds of [`is_control_free`] skip both checks and the display range check: they never
    /// touch the display, and they must work during takeover and with no working desktop.
    ///
    /// # Errors
    /// On an invalid agent, display or action, a display that is not the agent's, or while the
    /// user holds control.
    ///
    /// # Panics
    /// If the control-state mutex is poisoned.
    pub async fn agent_input(
        &self,
        agent_id: &str,
        display: i32,
        kind: &str,
        args: &[String],
    ) -> Result<InputOutput, DesktopError> {
        let with_debs = self.agent_input_with_debs(agent_id, display, kind, args);
        with_debs.await.map(|(out, _)| out)
    }

    /// [`Self::agent_input`], with the local `.deb` files an `exec_root` installed (empty for
    /// every other kind).
    ///
    /// # Errors
    /// # Panics
    /// As [`Self::agent_input`].
    pub async fn agent_input_with_debs(
        &self,
        agent_id: &str,
        display: i32,
        kind: &str,
        args: &[String],
    ) -> Result<(InputOutput, Vec<InstalledDeb>), DesktopError> {
        let id = validate_agent(agent_id)?;
        if is_control_free(kind) {
            let out = self.control_free_program_input(&id, kind, args).await;
            return out.map(|out| (out, Vec::new()));
        }
        if !(1..=MAX_DISPLAY).contains(&display) {
            return Err(DesktopError::InvalidArgument(format!(
                "display must be 1..={MAX_DISPLAY}"
            )));
        }
        let action = action_of(kind, args)?;
        self.check_display_and_control(&id, display, kind)?;
        self.run_action((&id, display), action).await
    }

    /// Refuses unless `display` is the agent's and the user does not hold its lock.
    fn check_display_and_control(
        &self,
        id: &str,
        display: i32,
        kind: &str,
    ) -> Result<(), DesktopError> {
        if self.displays.of(id) != Some(display) {
            tracing::warn!(user = %user_name(id), "display_mismatch: agent input refused");
            return Err(DesktopError::DisplayMismatch);
        }
        if self.held_by_user.lock().unwrap().contains(id) {
            tracing::warn!(
                user = %user_name(id),
                kind,
                "control_held_by_user: agent input refused while the user holds the lock"
            );
            return Err(DesktopError::ControlHeldByUser);
        }
        Ok(())
    }

    /// Runs a validated, permitted action on the agent's display.
    async fn run_action(
        &self,
        target: (&str, i32),
        action: Action,
    ) -> Result<(InputOutput, Vec<InstalledDeb>), DesktopError> {
        let (id, display) = target;
        let out = match action {
            Action::Xdotool(xdo_args) => self.xdotool(target, xdo_args).await,
            Action::Exec { command, timeout_s } => {
                self.exec(id, display, &command, timeout_s).await
            }
            Action::ExecRoot { command, timeout_s } => {
                return self.exec_root(id, &command, timeout_s).await;
            }
            Action::UiTree => self.ui_tree(id, display).await,
            Action::Screenshot => self.screenshot(id, display).await,
            Action::Install(packages) => self.installer.install(&packages).await,
            Action::WaitFor(w) => self.wait_for(target, &w).await,
            Action::SetValue(v) => self.set_value(target, &v).await,
            Action::StartProgram(p) => self.start_program(id, &p).await,
        };
        out.map(|out| (out, Vec::new()))
    }

    /// Runs one `xdotool` invocation as the agent, between a screen hash and the observation.
    async fn xdotool(
        &self,
        target: (&str, i32),
        xdo_args: Vec<String>,
    ) -> Result<InputOutput, DesktopError> {
        let user = user_name(target.0);
        let mut cmd_args: Vec<String> = vec![
            "-u".into(),
            user.clone(),
            "--".into(),
            "env".into(),
            format!("DISPLAY=:{}", target.1),
            format!("XAUTHORITY={}", self.xauthority(&user)),
            "xdotool".into(),
        ];
        cmd_args.extend(xdo_args);
        let before = self.screen_hash(target).await;
        let typed = typed_text_len(&cmd_args);
        let cmd = Cmd::new("runuser", cmd_args);
        run_ok(self.host.as_ref(), &cmd)
            .await
            .map_err(|e| redact_typed_text(e, &cmd, typed))?;
        Ok(self.observed(target, before, Map::new()).await)
    }
}
