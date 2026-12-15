//! Agent input: validation of the input kinds, the `xdotool` argv, and the `agent_input` entry.

use guard_proto::vmdaemon::v1::InstalledDeb;

use super::exec::EXEC_COMMAND_MAX_BYTES;
use super::exec_opts::{self, ExecRequest};
use super::jobs::{self, RunJob};
use super::programs::{self, StartProgram};
use super::read_page::{self, ReadPage};
use super::session::{DesktopManager, MAX_DISPLAY};
use super::set_value::{self, SetValue};
use super::wait::{self, WaitFor};
use crate::displays::{UNIT_PREFIX, UNIT_SUFFIX, USER_PREFIX};
use crate::error::DesktopError;
use crate::install;
use crate::transport::Transport;
use token_verify::input::{is_control_free, is_home_file, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};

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
    /// `sh -c <command>` as the agent, killed after `timeout_s` seconds, with the options `req`.
    Exec {
        command: String,
        timeout_s: i64,
        req: ExecRequest,
    },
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
    /// Starts a background job.
    RunJob(RunJob),
    /// Renders a web page headless and returns a window of its Markdown.
    ReadPage(ReadPage),
}

pub(super) use super::xdotool::xdotool_args;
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

/// The `exec` of `command` with the options `req`; malformed when the command or timeout is.
fn exec_action(command: &str, timeout: &str, req: ExecRequest) -> Result<Action, DesktopError> {
    let (command, timeout_s) =
        exec_args(command, timeout).ok_or_else(|| bad_input("malformed input arguments"))?;
    Ok(Action::Exec {
        command,
        timeout_s,
        req,
    })
}

/// Validates one agent input; the values are checked again here, never trusted from the token.
/// An `exec` is `[command, timeout]`, or with options `[command, timeout, cwd, safe, net]`
/// (see [`exec_opts::parse`]); an `exec_root` takes no options.
fn action_of(kind: &str, args: &[String]) -> Result<Action, DesktopError> {
    let malformed = || bad_input("malformed input arguments");
    match (kind, args) {
        ("exec", [command, timeout]) => exec_action(command, timeout, ExecRequest::default()),
        ("exec", [command, timeout, cwd, safe, net]) => {
            exec_action(command, timeout, exec_opts::parse(cwd, safe, net)?)
        }
        ("exec_root", [command, timeout]) => exec_args(command, timeout)
            .map(|(command, timeout_s)| Action::ExecRoot { command, timeout_s })
            .ok_or_else(malformed),
        ("ui_tree", []) => Ok(Action::UiTree),
        ("screenshot", []) => Ok(Action::Screenshot),
        ("install", _) => install::parse(args).map(Action::Install),
        ("wait_for", _) => wait::parse(args).map(Action::WaitFor),
        ("set_value", _) => set_value::parse(args).map(Action::SetValue),
        ("start_program", _) => programs::parse_start(args).map(Action::StartProgram),
        ("run_job", _) => jobs::parse(args).map(Action::RunJob),
        ("read_page", _) => read_page::parse(args).map(Action::ReadPage),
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
    /// `set_value` helpers on the agent's own display. An `exec` may name a working directory
    /// under the home, a safe run or registry access; a `run_job` starts a background job and,
    /// like `start_program`, takes the display and control checks. Refused with [`DesktopError::ControlHeldByUser`], before anything
    /// runs, while the user holds the lock, and with [`DesktopError::DisplayMismatch`] unless
    /// `display` is the one [`Self::ensure`] recorded for the agent's running desktop. Only the
    /// exact kinds of [`is_control_free`] skip both checks and the display range check: they never
    /// touch the display, and they must work during takeover and with no working desktop.
    /// Home file kinds ([`is_home_file`]) also skip them; during takeover only their reads run.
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
        self.agent_input_as(agent_id, display, kind, args, false)
            .await
    }

    /// [`Self::agent_input_with_debs`] for a task whose Guard token says `unattended`: an `exec`
    /// then runs with no way to the desktop's X server (#860 F3). The flag comes from the verified
    /// token, never from the arguments.
    ///
    /// # Errors
    /// # Panics
    /// As [`Self::agent_input`].
    pub async fn agent_input_as(
        &self,
        agent_id: &str,
        display: i32,
        kind: &str,
        args: &[String],
        unattended: bool,
    ) -> Result<(InputOutput, Vec<InstalledDeb>), DesktopError> {
        let id = validate_agent(agent_id)?;
        if is_home_file(kind) {
            let out = self.home_input(&id, kind, args).await;
            return out.map(|out| (out, Vec::new()));
        }
        if is_control_free(kind) {
            let mut out = self.control_free_program_input(&id, kind, args).await?;
            if kind == "list_programs" {
                out = self.mark_jobs(&id, out).await;
            }
            return Ok((out, Vec::new()));
        }
        if !(1..=MAX_DISPLAY).contains(&display) {
            return Err(DesktopError::InvalidArgument(format!(
                "display must be 1..={MAX_DISPLAY}"
            )));
        }
        let mut action = action_of(kind, args)?;
        if unattended {
            match &mut action {
                // The Guard never lets an unattended task use these, and no grant can cover
                // them: a Guard regression must not hand a routine root (#860).
                Action::ExecRoot { .. } | Action::Install(_) => {
                    tracing::warn!(
                        kind,
                        "unattended_refused: root input refused for an unattended task"
                    );
                    return Err(DesktopError::UnattendedRefused);
                }
                // Unattended work runs on vsock only, however the platform was deployed (a
                // Helm guard cannot cover Compose or a hand-written manifest): over tcp it has
                // no egress relay and keeps `AF_UNIX` (#860).
                Action::Exec { .. } | Action::StartProgram(_)
                    if self.cfg.transport != Transport::Vsock =>
                {
                    tracing::warn!(
                        kind,
                        "unattended_needs_vsock: unattended input refused on the tcp transport"
                    );
                    return Err(DesktopError::UnattendedNeedsVsock);
                }
                Action::Exec { req, .. } => req.unattended = true,
                Action::RunJob(job) => job.unattended = true,
                _ => {}
            }
        }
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
            Action::Xdotool(xdo_args) => self.xdotool_or_click(target, xdo_args).await,
            Action::Exec {
                command,
                timeout_s,
                req,
            } => self.exec(id, display, &command, timeout_s, &req).await,
            Action::ExecRoot { command, timeout_s } => {
                return self.exec_root(id, &command, timeout_s).await;
            }
            Action::UiTree => self.ui_tree(id, display).await,
            Action::Screenshot => self.screenshot(id, display).await,
            Action::Install(packages) => self.installer.install(&packages).await,
            Action::WaitFor(w) => self.wait_for(target, &w).await,
            Action::SetValue(v) => self.set_value(target, &v).await,
            Action::StartProgram(p) => self.start_program(id, &p).await,
            Action::RunJob(job) => self.run_job(id, &job).await,
            Action::ReadPage(page) => self.read_page(id, &page).await,
        };
        out.map(|out| (out, Vec::new()))
    }
}
