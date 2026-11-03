//! Agent input: validation of the input kinds, the `xdotool` argv, and the `agent_input` entry.

use super::exec::EXEC_COMMAND_MAX_BYTES;
use super::session::{DesktopManager, MAX_DISPLAY};
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::install;
use crate::shared::run_ok;
use token_verify::input::{EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};

/// Length of a ULID string.
const ULID_LEN: usize = 26;
/// Crockford base32 alphabet used by ULIDs.
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Milliseconds `xdotool type` waits between characters.
const TYPE_DELAY_MS: &str = "5";
/// Media type of `exec` and `ui_tree` results (a `ui_tree` result is plain text).
pub const CONTENT_TYPE_JSON: &str = "application/json";

/// What one agent input returned: empty for the xdotool kinds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InputOutput {
    /// Output of `exec`, `ui_tree` or `screenshot`.
    pub result: Vec<u8>,
    /// Media type of `result`; empty when `result` is.
    pub content_type: &'static str,
}

/// A validated agent input.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    /// One `xdotool` invocation with these arguments.
    Xdotool(Vec<String>),
    /// `sh -c <command>` as the agent, killed after `timeout_s` seconds.
    Exec { command: String, timeout_s: i64 },
    /// The windows and accessibility tree of the agent's desktop.
    UiTree,
    /// A PNG of the agent's display.
    Screenshot,
    /// `apt-get install` of these validated package names, as root.
    Install(Vec<String>),
}

pub(crate) fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN
        && s.chars().all(|c| ULID_ALPHABET.contains(c))
        && s.starts_with(|c: char| ('0'..='7').contains(&c))
}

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
    format!("agent-{lower_id}")
}

/// The agent id (uppercase ULID) behind a Linux user name made by [`user_name`]; `None` for any
/// other user.
#[must_use]
pub fn agent_id_of_user(user: &str) -> Option<String> {
    let id = user.strip_prefix("agent-")?.to_ascii_uppercase();
    is_ulid(&id).then_some(id)
}

pub(super) fn service_name(lower_id: &str) -> String {
    format!("magnet-desktop-{lower_id}.service")
}

// A dash in a slice name means nesting, so the slice avoids dashes in its leaf.
pub(super) fn slice_name(lower_id: &str) -> String {
    format!("magnet_agent_{lower_id}.slice")
}

fn bad_input(m: &str) -> DesktopError {
    DesktopError::InvalidArgument(m.to_string())
}

fn is_int(s: &str) -> bool {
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

/// The `xdotool` argv for one scroll direction (wheel buttons 4 to 7).
fn scroll_args(dir: &str) -> Result<Vec<String>, DesktopError> {
    let button = match dir {
        "up" => "4",
        "down" => "5",
        "left" => "6",
        "right" => "7",
        _ => return Err(bad_input("malformed input arguments")),
    };
    Ok(vec!["click".to_string(), button.to_string()])
}

/// The `xdotool` argv for one input action; the action is validated, never interpreted by a
/// shell.
pub(super) fn xdotool_args(kind: &str, args: &[String]) -> Result<Vec<String>, DesktopError> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let words = |v: &[&str]| v.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    match (kind, a.as_slice()) {
        ("move", [x, y]) if is_int(x) && is_int(y) => Ok(words(&["mousemove", x, y])),
        ("click", [b, rest @ ..]) if is_button(b) => click_args(b, rest),
        ("scroll", [dir]) => scroll_args(dir),
        ("type", [text]) if !text.is_empty() && text.len() <= 4_096 => {
            Ok(words(&["type", "--delay", TYPE_DELAY_MS, "--", text]))
        }
        ("key", [combo]) if is_key_combo(combo) => Ok(words(&["key", "--", combo])),
        ("move" | "click" | "scroll" | "type" | "key", _) => {
            Err(bad_input("malformed input arguments"))
        }
        _ => Err(bad_input(
            "kind must be move, click, scroll, type, key, exec, ui_tree, screenshot or install",
        )),
    }
}

/// Validates one agent input; the values are checked again here, never trusted from the token.
fn action_of(kind: &str, args: &[String]) -> Result<Action, DesktopError> {
    match (kind, args) {
        ("exec", [command, timeout]) => {
            let command_ok = !command.is_empty()
                && command.len() <= EXEC_COMMAND_MAX_BYTES
                && !command.contains('\0');
            let timeout_s = timeout
                .chars()
                .all(|c| c.is_ascii_digit())
                .then(|| timeout.parse::<i64>().ok())
                .flatten()
                .filter(|t| (EXEC_TIMEOUT_MIN_S..=EXEC_TIMEOUT_MAX_S).contains(t));
            match timeout_s {
                Some(timeout_s) if command_ok => Ok(Action::Exec {
                    command: command.clone(),
                    timeout_s,
                }),
                _ => Err(bad_input("malformed input arguments")),
            }
        }
        ("ui_tree", []) => Ok(Action::UiTree),
        ("screenshot", []) => Ok(Action::Screenshot),
        ("install", _) => install::parse(args).map(Action::Install),
        ("exec" | "ui_tree" | "screenshot", _) => Err(bad_input("malformed input arguments")),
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
    /// `sh -c` in a sandboxed unit for `exec`, and the `ui_tree` / `screenshot` helpers on the
    /// agent's own display. Refused with [`DesktopError::ControlHeldByUser`], before anything
    /// runs, while the user holds the lock, and with [`DesktopError::DisplayMismatch`] unless
    /// `display` is the one [`Self::ensure`] recorded for the agent's running desktop.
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
        let id = validate_agent(agent_id)?;
        if !(1..=MAX_DISPLAY).contains(&display) {
            return Err(DesktopError::InvalidArgument(format!(
                "display must be 1..={MAX_DISPLAY}"
            )));
        }
        let action = action_of(kind, args)?;
        if self.displays.of(&id) != Some(display) {
            tracing::warn!(user = %user_name(&id), "display_mismatch: agent input refused");
            return Err(DesktopError::DisplayMismatch);
        }
        if self.held_by_user.lock().unwrap().contains(&id) {
            tracing::warn!(
                user = %user_name(&id),
                kind,
                "control_held_by_user: agent input refused while the user holds the lock"
            );
            return Err(DesktopError::ControlHeldByUser);
        }
        let xdo_args = match action {
            Action::Xdotool(xdo_args) => xdo_args,
            Action::Exec { command, timeout_s } => {
                return self.exec(&id, display, &command, timeout_s).await;
            }
            Action::UiTree => return self.ui_tree(&id, display).await,
            Action::Screenshot => return self.screenshot(&id, display).await,
            Action::Install(packages) => return self.installer.install(&packages).await,
        };
        let mut cmd_args: Vec<String> = vec![
            "-u".into(),
            user_name(&id),
            "--".into(),
            "env".into(),
            format!("DISPLAY=:{display}"),
            format!("XAUTHORITY={}", self.xauthority(&user_name(&id))),
            "xdotool".into(),
        ];
        cmd_args.extend(xdo_args);
        run_ok(self.host.as_ref(), &Cmd::new("runuser", cmd_args)).await?;
        Ok(InputOutput::default())
    }
}
