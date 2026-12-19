//! `computer@1:exec` with `with_secret` (#45 path 2): the agent names one of its secrets for the
//! length of one command. The Guard opens a secret window for the exec (and only for it) when the
//! command is allowed; the egress proxy then attaches the secret to that VM's requests to the
//! secret's host while the window is open.
//!
//! The checks here are pure so they can be tested without a database. Every one that fails is a
//! BLOCK with its own reason; nothing is ever opened for a call that is not allowed.

use serde_json::Value;

use super::routine_grant::{command_action, Action, CommandAction};
use super::secrets_send::{
    valid_name, REASON_NOT_ATTACHED, REASON_NOT_FOUND, REASON_NOT_SET, REASON_REVOKED,
};
use super::{Decision, STAGE_HARD};
use crate::store::{Opened, UserSecret, MAX_WINDOW_SECS};

/// The exec argument that names the secret.
pub const WITH_SECRET_KEY: &str = "with_secret";

/// Seconds a window outlives the command's own `timeout_s`, so it never ends before the command.
pub const WINDOW_GRACE_SECS: u32 = 30;

/// Longest `timeout_s` of an exec (the tool schema's bound).
const EXEC_TIMEOUT_MAX_S: i64 = 600;

/// `with_secret` is not a string that is a secret name, or `timeout_s` is not an integer of 1 to 600.
pub const REASON_INVALID: &str = "with_secret_invalid";
/// `with_secret` on a command-running action that does not support it (`run_job`, `start_program`,
/// `exec_root`): a program may outlive any window.
pub const REASON_NOT_SUPPORTED: &str = "with_secret_not_supported";
/// A sub-agent never runs a command with a secret.
pub const REASON_SUB_AGENT: &str = "with_secret_sub_agent";
/// The task runs for, or descends from, a routine, and the owner has not allowed this secret for
/// unattended runs (`allow_unattended`, #198), or the lineage cannot be read: a routine's grant
/// covers commands, not secrets.
pub const REASON_ROUTINE: &str = "with_secret_routine";
/// The agent has no computer row to run the command on.
pub const REASON_NO_COMPUTER: &str = "no_computer";
/// Another command of the agent already has a window of this secret on this VM.
pub const REASON_BUSY: &str = "secret_window_busy";
/// The command already ended: nothing may open for it any more.
pub const REASON_EXEC_ENDED: &str = "secret_window_exec_ended";

/// What the call's `with_secret` says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WithSecret {
    /// No such argument.
    Absent,
    /// A well-formed secret name.
    Name(String),
    /// Present, but not a string that is a secret name.
    Invalid,
}

/// Reads `with_secret` of the call's arguments. Arguments that are not an object have none.
#[must_use]
pub fn with_secret(arguments: &Value) -> WithSecret {
    let Some(value) = arguments.as_object().and_then(|o| o.get(WITH_SECRET_KEY)) else {
        return WithSecret::Absent;
    };
    match value.as_str() {
        Some(name) if valid_name(name) => WithSecret::Name(name.to_string()),
        _ => WithSecret::Invalid,
    }
}

/// Whether `tool_ref` is `exec` (any version) of the computer tool.
#[must_use]
pub fn is_exec(tool_ref: &str) -> bool {
    matches!(
        command_action(tool_ref),
        Some(CommandAction::Grantable(Action::Exec))
    )
}

/// Whether `tool_ref` runs a command but is not `exec`: `with_secret` on it is refused.
#[must_use]
pub fn is_unsupported_command(tool_ref: &str) -> bool {
    command_action(tool_ref).is_some() && !is_exec(tool_ref)
}

fn block(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

/// The BLOCK of a `with_secret` on a command action that does not support it.
#[must_use]
pub fn not_supported() -> Decision {
    block(REASON_NOT_SUPPORTED)
}

/// The BLOCK of a `with_secret` that is not a secret name (or an exec without a usable timeout).
#[must_use]
pub fn invalid() -> Decision {
    block(REASON_INVALID)
}

/// The BLOCK of a sub-agent's `with_secret`.
#[must_use]
pub fn sub_agent() -> Decision {
    block(REASON_SUB_AGENT)
}

/// The BLOCK of a `with_secret` under a routine that the owner did not allow for this secret.
#[must_use]
pub fn routine() -> Decision {
    block(REASON_ROUTINE)
}

/// The BLOCK of an agent that has no computer.
#[must_use]
pub fn no_computer() -> Decision {
    block(REASON_NO_COMPUTER)
}

/// How long a window for this exec lasts: its `timeout_s` plus [`WINDOW_GRACE_SECS`], never more
/// than [`MAX_WINDOW_SECS`]. `None` when `timeout_s` is missing, not an integer or outside 1 to 600
/// (such an exec is refused by the tool schema anyway; a window is never opened for it).
#[must_use]
pub fn window_ttl(arguments: &Value) -> Option<u32> {
    let secs = arguments.as_object()?.get("timeout_s")?.as_i64()?;
    if !(1..=EXEC_TIMEOUT_MAX_S).contains(&secs) {
        return None;
    }
    let secs = u32::try_from(secs).ok()?;
    Some(secs.saturating_add(WINDOW_GRACE_SECS).min(MAX_WINDOW_SECS))
}

/// What the stored secret asks of this exec.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Need {
    /// The secret lists this agent: a window must be open for the exec.
    Window,
    /// The secret is "ask me each time" (and lists this agent): the user approves this
    /// very command first (an ASK, [`super::secrets_send::ask_each_time`]), and only then is a
    /// window opened for it. Never a window without an approval.
    Approval,
}

/// The checks against the stored secret, in the order `secrets@1:send` reports them: a secret that
/// does not exist, is revoked or is not set is reported as such; another agent's secret says only
/// that it is not attached to the caller. A secret that asks each time is [`Need::Approval`].
///
/// # Errors
/// The BLOCK for the first check that fails.
pub fn check_secret(agent_id: &str, secret: Option<&UserSecret>) -> Result<Need, Decision> {
    let Some(secret) = secret else {
        return Err(block(REASON_NOT_FOUND));
    };
    if secret.status == "revoked" {
        return Err(block(REASON_REVOKED));
    }
    if secret.status != "set" {
        return Err(block(REASON_NOT_SET));
    }
    // An empty list means no agent (#45 W8): the secret is nobody's.
    if !secret.agent_ids.iter().any(|a| a == agent_id) {
        return Err(block(REASON_NOT_ATTACHED));
    }
    Ok(if secret.ask_each_time {
        Need::Approval
    } else {
        Need::Window
    })
}

/// Whether a routine's task may run a command with this secret (#198): the owner turned
/// `allow_unattended` on, and the secret passes every plain check ([`check_secret`]: it exists, is
/// set and lists the agent) without asking each time. A secret that is missing, not allowed, or
/// both allowed and asking each time (which the table forbids) is not.
#[must_use]
pub fn unattended_allowed(agent_id: &str, secret: Option<&UserSecret>) -> bool {
    let Some(secret) = secret else {
        return false;
    };
    secret.allow_unattended && check_secret(agent_id, Some(secret)) == Ok(Need::Window)
}

/// The BLOCK for a window that was not opened, `None` when it was. `AlreadyOpen` is the plain
/// answer; the caller turns it into a pass first when the open window is this very exec's.
#[must_use]
pub fn refused(opened: Opened) -> Option<Decision> {
    match opened {
        Opened::Yes => None,
        Opened::NoSuchSecret => Some(block(REASON_NOT_FOUND)),
        Opened::AlreadyOpen => Some(block(REASON_BUSY)),
        Opened::ExecEnded => Some(block(REASON_EXEC_ENDED)),
    }
}

#[cfg(test)]
#[path = "secrets_exec_tests.rs"]
mod tests;
