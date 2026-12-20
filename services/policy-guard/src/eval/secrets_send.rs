use serde_json::Value;
use service_kit::host::normalize_host;

use super::{Decision, Grant, GrantMode, STAGE_HARD};
use crate::store::UserSecret;

pub const SECRETS_SEND_REF: &str = "secrets@1:send";

const USER_HANDLE_PREFIX: &str = "user.";

const STATUS_SET: &str = "set";
const STATUS_REVOKED: &str = "revoked";

const SCHEME: &str = "https";
const HTTPS_PORT: u16 = 443;

const FOLDED_HOSTS: [&str; 3] = ["github.com", "api.github.com", "uploads.github.com"];

const NAME_MAX: usize = 40;

pub const REASON_INVALID: &str = "secret_send_invalid";
pub const REASON_HTTPS_ONLY: &str = "secret_send_https_only";
pub const REASON_SUB_AGENT: &str = "secret_send_sub_agent";
pub const REASON_CREDENTIAL_MISMATCH: &str = "secret_credential_mismatch";
pub const REASON_DESTINATION_MISMATCH: &str = "destination_mismatch";
pub const REASON_NOT_FOUND: &str = "secret_not_found";
pub const REASON_REVOKED: &str = "secret_revoked";
pub const REASON_NOT_SET: &str = "secret_not_set";
pub const REASON_NOT_ATTACHED: &str = "secret_not_attached_to_you";
pub const REASON_HOST_MISMATCH: &str = "secret_host_mismatch";
pub const REASON_PREFIX_MISMATCH: &str = "secret_prefix_mismatch";

pub const REASON_NEEDS_WINDOW: &str = "secret_needs_window";
pub const REASON_ASK_EACH_TIME: &str = "secret_ask_each_time";
pub const REASON_UNATTENDED_SECRET_ASK: &str = "unattended_secret_ask";

#[must_use]
pub fn is_secrets_send(tool_ref: &str) -> bool {
    tool_ref == SECRETS_SEND_REF
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendArgs {
    pub secret: String,
    pub method: &'static str,
    pub url: String,
    pub body: Option<Value>,
}

impl SendArgs {
    #[must_use]
    pub fn cred(&self) -> String {
        format!("{USER_HANDLE_PREFIX}{}", self.secret)
    }

    #[must_use]
    pub fn body_bytes(&self) -> Vec<u8> {
        self.body
            .as_ref()
            .map_or_default(::action_hash::canonicalize)
    }
}

pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= NAME_MAX
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[must_use]
pub fn parse_args(arguments: &Value) -> Option<SendArgs> {
    let object = arguments.as_object()?;
    if object
        .keys()
        .any(|k| !matches!(k.as_str(), "secret" | "method" | "url" | "body"))
    {
        return None;
    }
    let secret = object.get("secret")?.as_str().filter(|s| valid_name(s))?;
    let method = match object.get("method")?.as_str()? {
        "GET" => "GET",
        "POST" => "POST",
        _ => return None,
    };
    let url = object.get("url")?.as_str().filter(|u| !u.is_empty())?;
    let body = match object.get("body") {
        None => None,
        Some(b) if b.is_object() && method == "POST" => Some(b.clone()),
        Some(_) => return None,
    };
    Some(SendArgs {
        secret: secret.to_string(),
        method,
        url: url.to_string(),
        body,
    })
}

#[must_use]
pub fn grant_allows(grant: Option<&Grant>, tool_ref: &str) -> bool {
    let action = super::parse_tool_ref(tool_ref).map_or("", |(_, _, action)| action);
    grant.is_some_and(|g| g.mode != GrantMode::Deny && g.covers_action(action))
}

fn path_of(url: &str) -> &str {
    let rest = url.split_once("://").map_or("", |(_, rest)| rest);
    let from = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let tail = &rest[from..];
    let path = tail.split(['?', '#']).next().unwrap_or("");
    if path.is_empty() {
        "/"
    } else {
        path
    }
}

fn segment_is_dot(segment: &str) -> bool {
    let s = segment.replace("%2e", ".").replace("%2E", ".");
    s == "." || s == ".."
}

fn path_is_unsafe(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    path.contains('\\')
        || lower.contains("%2f")
        || lower.contains("%5c")
        || path.contains("//")
        || path.split('/').any(segment_is_dot)
}

fn path_under(path: &str, prefixes: &[String], fold: bool) -> bool {
    if prefixes.is_empty() {
        return true;
    }
    if path_is_unsafe(path) {
        return false;
    }
    let case = |s: &str| {
        if fold {
            s.to_ascii_lowercase()
        } else {
            s.to_string()
        }
    };
    let segments: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(case)
        .collect();
    prefixes.iter().any(|prefix| {
        let wanted: Vec<String> = prefix
            .split('/')
            .filter(|s| !s.is_empty())
            .map(case)
            .collect();
        wanted.len() <= segments.len() && wanted.iter().zip(&segments).all(|(a, b)| a == b)
    })
}

#[derive(Debug, Clone, Copy)]
pub struct Call<'a> {
    pub agent_id: &'a str,
    pub is_sub_agent: bool,
    pub credential_handle: &'a str,
    pub destination: &'a str,
}

fn block(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

#[must_use]
pub fn risk_mismatch() -> Decision {
    block(REASON_INVALID)
}

pub fn check_call(call: &Call<'_>, args: Option<SendArgs>) -> Result<SendArgs, Decision> {
    if call.is_sub_agent {
        return Err(block(REASON_SUB_AGENT));
    }
    let args = args.ok_or_else(|| block(REASON_INVALID))?;
    if !call.credential_handle.is_empty() && call.credential_handle != args.cred() {
        return Err(block(REASON_CREDENTIAL_MISMATCH));
    }
    if call.destination != args.url {
        return Err(block(REASON_DESTINATION_MISMATCH));
    }
    match super::parse_destination(&args.url, args.method) {
        Some(d) if d.scheme == SCHEME && d.port == HTTPS_PORT => Ok(args),
        Some(_) => Err(block(REASON_HTTPS_ONLY)),
        None => Err(block(REASON_INVALID)),
    }
}

#[must_use]
pub fn ask_each_time(unattended: bool) -> Decision {
    if unattended {
        block(REASON_UNATTENDED_SECRET_ASK)
    } else {
        Decision::ask(STAGE_HARD, REASON_ASK_EACH_TIME)
    }
}

#[must_use]
pub fn check_secret(
    call: &Call<'_>,
    args: &SendArgs,
    secret: Option<&UserSecret>,
) -> Option<Decision> {
    let Some(secret) = secret else {
        return Some(block(REASON_NOT_FOUND));
    };
    if secret.status == STATUS_REVOKED {
        return Some(block(REASON_REVOKED));
    }
    if secret.status != STATUS_SET {
        return Some(block(REASON_NOT_SET));
    }
    if !secret.agent_ids.iter().any(|a| a == call.agent_id) {
        return Some(block(REASON_NOT_ATTACHED));
    }
    let Some(dest) = super::parse_destination(&args.url, args.method) else {
        return Some(block(REASON_INVALID));
    };
    if dest.host != normalize_host(&secret.host) {
        return Some(block(REASON_HOST_MISMATCH));
    }
    let fold = FOLDED_HOSTS.iter().any(|h| *h == dest.host);
    if !path_under(path_of(&args.url), &secret.path_prefixes, fold) {
        return Some(block(REASON_PREFIX_MISMATCH));
    }
    None
}

#[cfg(test)]
#[path = "secrets_send_tests.rs"]
mod tests;
