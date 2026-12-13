//! `secrets@1:send` (#45 path 1): an HTTPS request the agent asks the platform to make with one of
//! its user secrets. Nothing runs in the agent's computer, so it works whatever the VM state.
//!
//! Unlike the other `secrets@` actions the Guard dispatches it: it signs an execution token for the
//! destination URL, with the credential handle `user.<secret>` taken from the `secret` argument, and
//! connector-runner sends the request through the egress proxy, which injects the value. The agent
//! never sees the value. Before any token is signed the Guard reads the secret under the user's row
//! level security ([`crate::store::UserSecret`]) and checks every condition in [`check`]; each one
//! that fails, or cannot be read, is a BLOCK with its own reason. The checks are pure so they can be
//! tested without a database.

use serde_json::Value;
use service_kit::host::normalize_host;

use super::{Decision, Grant, GrantMode, STAGE_HARD};
use crate::store::UserSecret;

/// The one tool ref of the send action.
pub const SECRETS_SEND_REF: &str = "secrets@1:send";

/// Prefix of the credential handle of a user secret.
const USER_HANDLE_PREFIX: &str = "user.";

/// Status of a secret whose value the user has entered.
const STATUS_SET: &str = "set";
/// Status of a secret the user revoked.
const STATUS_REVOKED: &str = "revoked";

/// Only HTTPS, on its default port: a secret never goes out in clear text, and the proxy pins hosts,
/// not ports.
const SCHEME: &str = "https";
const HTTPS_PORT: u16 = 443;

/// Hosts whose paths are case-insensitive; mirrors `FOLDED_HOSTS` in the egress proxy's
/// `vm/route_select.rs`, where the secret's prefixes were lower-cased on the way in.
const FOLDED_HOSTS: [&str; 3] = ["github.com", "api.github.com", "uploads.github.com"];

/// A secret's name: the same pattern the `secrets` tool and the database enforce.
const NAME_MAX: usize = 40;

/// Reasons of a BLOCK, all at the hard-rules stage.
pub const REASON_INVALID: &str = "secret_send_invalid";
/// The URL is well formed but is not HTTPS on port 443: plain HTTP or another port.
pub const REASON_HTTPS_ONLY: &str = "secret_send_https_only";
/// The call comes from a sub-agent, which never sends with a secret.
pub const REASON_SUB_AGENT: &str = "secret_send_sub_agent";
/// The proposed credential handle is not the one the `secret` argument names.
pub const REASON_CREDENTIAL_MISMATCH: &str = "secret_credential_mismatch";
/// The proposed destination is not the `url` argument.
pub const REASON_DESTINATION_MISMATCH: &str = "destination_mismatch";
/// The user has no secret of that name.
pub const REASON_NOT_FOUND: &str = "secret_not_found";
/// The secret is revoked.
pub const REASON_REVOKED: &str = "secret_revoked";
/// The user has not entered the value yet.
pub const REASON_NOT_SET: &str = "secret_not_set";
/// The secret is attached to other agents and not to the caller.
pub const REASON_NOT_ATTACHED: &str = "secret_not_attached_to_you";
/// The URL is not on the secret's host.
pub const REASON_HOST_MISMATCH: &str = "secret_host_mismatch";
/// The URL's path is outside the secret's path prefixes.
pub const REASON_PREFIX_MISMATCH: &str = "secret_prefix_mismatch";

/// The wire string the egress proxy refuses a request with when an "ask me each time" secret has no
/// open window (`secret_needs_window`). The Guard no longer blocks with it: it asks the user
/// ([`REASON_ASK_EACH_TIME`]). Kept so the proxy's string and the Guard's tests stay one code.
pub const REASON_NEEDS_WINDOW: &str = "secret_needs_window";
/// The ASK of a use of an "ask me each time" secret: one approval card per call (#45 W5).
pub const REASON_ASK_EACH_TIME: &str = "secret_ask_each_time";
/// The BLOCK of the same use in a run nobody attends: no one is there to approve.
pub const REASON_UNATTENDED_SECRET_ASK: &str = "unattended_secret_ask";

/// Whether `tool_ref` is the send action.
#[must_use]
pub fn is_secrets_send(tool_ref: &str) -> bool {
    tool_ref == SECRETS_SEND_REF
}

/// The arguments of a send, read once and strictly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendArgs {
    /// Name of the user secret.
    pub secret: String,
    /// `GET` or `POST`.
    pub method: &'static str,
    /// The URL to request.
    pub url: String,
    /// The JSON body of a POST; `None` for a GET or a POST without one.
    pub body: Option<Value>,
}

impl SendArgs {
    /// The credential handle the proxy resolves: `user.<secret>`, derived here and never taken from
    /// the request.
    #[must_use]
    pub fn cred(&self) -> String {
        format!("{USER_HANDLE_PREFIX}{}", self.secret)
    }

    /// The canonical bytes the token's body hash covers and connector-runner POSTs: the `body`
    /// argument, empty when there is none.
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

/// The arguments `{secret, method, url, body?}`, or `None` for anything else: another key, a wrong
/// type, a bad name, a method other than `GET`/`POST`, a body that is not an object, or a body on a
/// GET.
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

/// Whether the agent's grant on the `secrets` tool lets this action through at all. The send checks
/// run only then: a call the grant blocks anyway must not tell the agent whether a secret exists.
#[must_use]
pub fn grant_allows(grant: Option<&Grant>, tool_ref: &str) -> bool {
    let action = super::parse_tool_ref(tool_ref).map_or("", |(_, _, action)| action);
    grant.is_some_and(|g| g.mode != GrantMode::Deny && g.covers_action(action))
}

/// The path of `url` as the token's destination carries it: no query, no fragment.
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

/// A path the proxy would refuse anyway, or one it would read differently from this check: a
/// backslash, an encoded slash or backslash, a dot segment (also encoded), an empty segment.
fn path_is_unsafe(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    path.contains('\\')
        || lower.contains("%2f")
        || lower.contains("%5c")
        || path.contains("//")
        || path.split('/').any(segment_is_dot)
}

/// Whether `path` sits under one of `prefixes` on whole segments. No prefixes means the whole host.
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

/// Everything the check needs besides the secret's row.
#[derive(Debug, Clone, Copy)]
pub struct Call<'a> {
    /// The calling agent.
    pub agent_id: &'a str,
    /// Whether a sub-agent made the call.
    pub is_sub_agent: bool,
    /// The credential handle the request proposed (empty or the derived one).
    pub credential_handle: &'a str,
    /// The destination the request proposed.
    pub destination: &'a str,
}

fn block(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

/// The BLOCK of a POST the tool registry classifies as a read.
#[must_use]
pub fn risk_mismatch() -> Decision {
    block(REASON_INVALID)
}

/// The checks that need no database: the call's own consistency. The parsed arguments on success,
/// else the BLOCK.
///
/// # Errors
/// A sub-agent call, arguments that do not parse, a proposed credential handle other than the one
/// the `secret` argument names, a destination other than the `url` argument, a URL that does not
/// parse, or a URL that parses but is not plain HTTPS on port 443 (`REASON_HTTPS_ONLY`).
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

/// What a use of an "ask me each time" secret that is not yet approved gets: an ASK (the approval
/// card of this very call), or in an unattended run a BLOCK, because nobody could answer. Asked only
/// after [`check_secret`] passed, so it tells the agent nothing it could not already read from
/// `secrets__list`. The ASK is never convertible to a standing rule (`api/convertible.rs`).
#[must_use]
pub fn ask_each_time(unattended: bool) -> Decision {
    if unattended {
        block(REASON_UNATTENDED_SECRET_ASK)
    } else {
        Decision::ask(STAGE_HARD, REASON_ASK_EACH_TIME)
    }
}

/// The checks against the stored secret. `None` when the secret may be used for this call.
///
/// The order matters for what the agent learns: a secret that does not exist, is revoked or is not
/// set is reported as such (the agent already sees all of that in `secrets__list`); another agent's
/// secret says only that it is not attached to the caller, before its host or prefixes are compared.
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
    // An empty list means every agent, until P10 changes that.
    if !secret.agent_ids.is_empty() && !secret.agent_ids.iter().any(|a| a == call.agent_id) {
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
