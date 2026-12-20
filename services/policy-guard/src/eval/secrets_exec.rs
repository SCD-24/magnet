use serde_json::Value;

use super::routine_grant::{command_action, Action, CommandAction};
use super::secrets_send::{
    valid_name, REASON_NOT_ATTACHED, REASON_NOT_FOUND, REASON_NOT_SET, REASON_REVOKED,
};
use super::{Decision, STAGE_HARD};
use crate::store::{Opened, UserSecret, MAX_WINDOW_SECS};

pub const WITH_SECRET_KEY: &str = "with_secret";

pub const WINDOW_GRACE_SECS: u32 = 30;

const EXEC_TIMEOUT_MAX_S: i64 = 600;

pub const REASON_INVALID: &str = "with_secret_invalid";
pub const REASON_NOT_SUPPORTED: &str = "with_secret_not_supported";
pub const REASON_SUB_AGENT: &str = "with_secret_sub_agent";
pub const REASON_ROUTINE: &str = "with_secret_routine";
pub const REASON_NO_COMPUTER: &str = "no_computer";
pub const REASON_BUSY: &str = "secret_window_busy";
pub const REASON_EXEC_ENDED: &str = "secret_window_exec_ended";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WithSecret {
    Absent,
    Name(String),
    Invalid,
}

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

#[must_use]
pub fn is_exec(tool_ref: &str) -> bool {
    matches!(
        command_action(tool_ref),
        Some(CommandAction::Grantable(Action::Exec))
    )
}

#[must_use]
pub fn is_unsupported_command(tool_ref: &str) -> bool {
    command_action(tool_ref).is_some() && !is_exec(tool_ref)
}

fn block(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

#[must_use]
pub fn not_supported() -> Decision {
    block(REASON_NOT_SUPPORTED)
}

#[must_use]
pub fn invalid() -> Decision {
    block(REASON_INVALID)
}

#[must_use]
pub fn sub_agent() -> Decision {
    block(REASON_SUB_AGENT)
}

#[must_use]
pub fn routine() -> Decision {
    block(REASON_ROUTINE)
}

#[must_use]
pub fn no_computer() -> Decision {
    block(REASON_NO_COMPUTER)
}

#[must_use]
pub fn window_ttl(arguments: &Value) -> Option<u32> {
    let secs = arguments.as_object()?.get("timeout_s")?.as_i64()?;
    if !(1..=EXEC_TIMEOUT_MAX_S).contains(&secs) {
        return None;
    }
    let secs = u32::try_from(secs).ok()?;
    Some(secs.saturating_add(WINDOW_GRACE_SECS).min(MAX_WINDOW_SECS))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Need {
    Window,
    Approval,
}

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
    if !secret.agent_ids.iter().any(|a| a == agent_id) {
        return Err(block(REASON_NOT_ATTACHED));
    }
    Ok(if secret.ask_each_time {
        Need::Approval
    } else {
        Need::Window
    })
}

#[must_use]
pub fn unattended_allowed(agent_id: &str, secret: Option<&UserSecret>) -> bool {
    let Some(secret) = secret else {
        return false;
    };
    secret.allow_unattended && check_secret(agent_id, Some(secret)) == Ok(Need::Window)
}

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
