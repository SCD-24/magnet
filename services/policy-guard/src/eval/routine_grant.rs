//! The per-routine grant of #860 section 1, as the Guard reads it: whether the grant the user gave
//! a routine covers one program start of that routine's unattended run. Pure: the store loads the
//! facts, the caller supplies the call, and the DB clock supplies `now` (never the agent's).
//!
//! This is the Rust twin of `routineGrantCovers` and `routineSpecHash` in
//! `packages/runtime-contracts/src/routine-grant.ts`; both read the shared vectors in
//! `services/policy-guard/testdata/routine-grant-vectors.json`, so a change to one side that the
//! other does not follow fails a test. The stage only ever refuses: it never lifts the unattended
//! high-risk block or any other rule, so a covered call is decided by the stages after it.
//!
//! Fail closed: a missing, revoked, expired, unreadable or not-matching grant, a routine that no
//! longer exists, and an argument the grant does not know are all refusals.

use std::collections::BTreeSet;

use ring::digest::{digest, SHA256};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::store::{RoutineGrantFacts, StoredGrant};

/// The routine's spec changed since the user granted (agent, kind, event filter or prompt).
pub const REASON_SPEC_CHANGED: &str = "grant_spec_changed";
/// The grant starts in the future.
pub const REASON_NOT_YET_VALID: &str = "grant_not_yet_valid";
/// The grant ended.
pub const REASON_EXPIRED: &str = "grant_expired";
/// The action is not one a grant can name, or the call asks for the real desktop.
pub const REASON_ACTION_NOT_COVERED: &str = "grant_action_not_covered";
/// No entry of the grant names this exact call.
pub const REASON_COMMAND_NOT_GRANTED: &str = "grant_command_not_granted";
/// The call runs longer than the grant's wall clock.
pub const REASON_LIMIT_EXCEEDED: &str = "grant_limit_exceeded";
/// The routine has no grant, or no longer exists.
pub const REASON_MISSING: &str = "grant_missing";
/// The user revoked the grant (or replaced it, and this is not the newest, which is not read).
pub const REASON_REVOKED: &str = "grant_revoked";
/// The stored grant does not parse as a grant.
pub const REASON_UNREADABLE: &str = "grant_unreadable";
/// An unattended task that may belong to a routine could not be traced to it or to none: its
/// command is refused, never passed as "no routine".
pub const REASON_ORIGIN_UNRESOLVED: &str = "grant_origin_unresolved";

/// The tool id of the computer tool.
const COMPUTER_TOOL: &str = "computer";
/// Longest a grant lives, in seconds (`ROUTINE_GRANT_MAX_TTL_S`).
const MAX_TTL_S: i64 = 2_592_000;
/// Most entries one grant lists (`ROUTINE_GRANT_MAX_COMMANDS`).
const MAX_COMMANDS: usize = 32;
/// What an `exec` runs for at most (`ROUTINE_GRANT_EXEC_TIMEOUT_MAX_S`).
const EXEC_TIMEOUT_MAX_S: i64 = 600;
/// What `run_job` runs for when `minutes` is left out (`ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES`).
const RUN_JOB_DEFAULT_MINUTES: i64 = 30;
const SECONDS_PER_MINUTE: i64 = 60;

/// The computer actions a grant can cover.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    /// `start_program`.
    StartProgram,
    /// `exec`.
    Exec,
    /// `run_job`.
    RunJob,
}

/// What a computer tool ref names, as far as the stage is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandAction {
    /// A grantable action.
    Grantable(Action),
    /// `exec_root`: runs a command and is never grantable.
    Never,
}

/// The command-running computer action `tool_ref` names, at any tool version; `None` for every
/// other tool and action, which the stage leaves alone.
#[must_use]
pub fn command_action(tool_ref: &str) -> Option<CommandAction> {
    let (tool, _version, action) = super::parse_tool_ref(tool_ref)?;
    if tool != COMPUTER_TOOL {
        return None;
    }
    match action {
        "start_program" => Some(CommandAction::Grantable(Action::StartProgram)),
        "exec" => Some(CommandAction::Grantable(Action::Exec)),
        "run_job" => Some(CommandAction::Grantable(Action::RunJob)),
        "exec_root" => Some(CommandAction::Never),
        _ => None,
    }
}

/// Whether the program gets a hidden display (`display`) or none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Mode {
    None,
    Display,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(clippy::struct_field_names)] // The stored entry's own field names.
struct Command {
    action: Action,
    command: String,
    mode: Mode,
    ports: Vec<i64>,
    cwd: Option<String>,
    net: Option<String>,
    safe: Option<bool>,
}

impl Command {
    /// The refinements of `routineGrantCommandSchema`, checked again on read.
    fn well_formed(&self) -> bool {
        let shell = self.action != Action::StartProgram;
        (!shell || (self.mode == Mode::None && self.ports.is_empty()))
            && (shell || (self.cwd.is_none() && self.net.is_none() && self.safe.is_none()))
            && (self.safe.is_none()
                || (self.action == Action::Exec && self.cwd.is_some() && self.net.is_none()))
            && !self.command.is_empty()
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)] // The caps the runtime enforces are parsed so an odd shape is refused.
struct Limits {
    wall_clock_s: i64,
    cpu_s: i64,
    memory_mib: i64,
    processes: i64,
}

/// A grant as stored, parsed strictly.
#[derive(Debug)]
struct Grant {
    spec_hash: String,
    created_at: i64,
    expires_at: i64,
    commands: Vec<Command>,
    wall_clock_s: i64,
}

fn parse_grant(g: &StoredGrant) -> Option<Grant> {
    let commands: Vec<Command> = serde_json::from_value(g.commands.clone()).ok()?;
    let _hosts: Vec<String> = serde_json::from_value(g.hosts.clone()).ok()?;
    let limits: Limits = serde_json::from_value(g.limits.clone()).ok()?;
    let ok = (1..=MAX_COMMANDS).contains(&commands.len())
        && commands.iter().all(Command::well_formed)
        && is_sha256_hex(&g.spec_hash)
        && g.expires_at > g.created_at
        && g.expires_at - g.created_at <= MAX_TTL_S
        && limits.wall_clock_s >= 1;
    ok.then(|| Grant {
        spec_hash: g.spec_hash.clone(),
        created_at: g.created_at,
        expires_at: g.expires_at,
        commands,
        wall_clock_s: limits.wall_clock_s,
    })
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `routineSpecHash`: lowercase hex SHA-256 over the RFC 8785 form of
/// `{agent_id, kind, event_filter, prompt}`; a missing event filter is `null`.
#[must_use]
pub fn spec_hash(agent_id: &str, kind: &str, event_filter: Option<&Value>, prompt: &str) -> String {
    let mut spec = Map::new();
    spec.insert("agent_id".into(), Value::from(agent_id));
    spec.insert("kind".into(), Value::from(kind));
    spec.insert(
        "event_filter".into(),
        event_filter.cloned().unwrap_or(Value::Null),
    );
    spec.insert("prompt".into(), Value::from(prompt));
    let bytes = action_hash::canonicalize(&Value::Object(spec));
    hex::encode(digest(&SHA256, &bytes))
}

/// An integer argument as given: absent, present but not an integer, or the integer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Num {
    Absent,
    NotInteger,
    Int(i64),
}

/// The call a routine task proposes, as far as the grant judges it.
#[derive(Debug)]
struct Call {
    action: Action,
    command: String,
    display: bool,
    desktop: bool,
    cwd: Option<String>,
    net: Option<String>,
    safe: Option<bool>,
    timeout_s: Num,
    minutes: Num,
    keep_awake_minutes: Num,
}

/// The argument names each action takes; a name outside the list refuses the call, so a new tool
/// input is never silently outside the grant (the seed test in `api-contract` pins the same lists).
fn known_keys(action: Action) -> &'static [&'static str] {
    match action {
        Action::Exec => &["command", "cwd", "net", "safe", "timeout_s"],
        Action::RunJob => &["command", "cwd", "minutes", "name", "net"],
        Action::StartProgram => &[
            "command",
            "desktop",
            "display",
            "keep_awake_minutes",
            "name",
        ],
    }
}

fn num(args: &Map<String, Value>, key: &str) -> Num {
    match args.get(key) {
        None => Num::Absent,
        Some(v) => v
            .as_i64()
            .or_else(|| v.as_u64().and_then(|u| i64::try_from(u).ok()))
            .map_or(Num::NotInteger, Num::Int),
    }
}

/// A string argument: `Ok(None)` when absent, `Err` when present and not a string.
fn text(args: &Map<String, Value>, key: &str) -> Result<Option<String>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(()),
    }
}

/// A boolean argument: `Ok(None)` when absent, `Err` when present and not a boolean.
fn flag(args: &Map<String, Value>, key: &str) -> Result<Option<bool>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(()),
    }
}

impl Call {
    /// `None` when the arguments are not an object, hold an argument the action does not take, or
    /// give an option the wrong type: the grant cannot judge such a call, so it is refused.
    fn from_arguments(action: Action, arguments: &Value) -> Option<Self> {
        let args = arguments.as_object()?;
        if !args
            .keys()
            .all(|k| known_keys(action).contains(&k.as_str()))
        {
            return None;
        }
        let command = text(args, "command").ok()??;
        Some(Self {
            action,
            command,
            display: flag(args, "display").ok()?.unwrap_or(false),
            desktop: flag(args, "desktop").ok()?.unwrap_or(false),
            cwd: text(args, "cwd").ok()?,
            net: text(args, "net").ok()?,
            safe: flag(args, "safe").ok()?,
            timeout_s: num(args, "timeout_s"),
            minutes: num(args, "minutes"),
            keep_awake_minutes: num(args, "keep_awake_minutes"),
        })
    }
}

/// Whether one entry names the call's action, text, display mode, `cwd`, `net` and `safe`.
fn entry_covers(c: &Command, call: &Call) -> bool {
    let mode = if call.display {
        Mode::Display
    } else {
        Mode::None
    };
    c.action == call.action
        && c.command == call.command
        && c.mode == mode
        && c.cwd == call.cwd
        && c.net == call.net
        && c.safe.unwrap_or(false) == call.safe.unwrap_or(false)
}

fn fits_wall_clock(grant: &Grant, call: &Call) -> bool {
    let fits_minutes = |n: Num| match n {
        Num::Int(m) => {
            m >= 1
                && m.checked_mul(SECONDS_PER_MINUTE)
                    .is_some_and(|s| s <= grant.wall_clock_s)
        }
        _ => false,
    };
    match call.action {
        Action::Exec => match call.timeout_s {
            Num::Int(t) => (1..=EXEC_TIMEOUT_MAX_S).contains(&t) && t <= grant.wall_clock_s,
            _ => false,
        },
        Action::RunJob => fits_minutes(match call.minutes {
            Num::Absent => Num::Int(RUN_JOB_DEFAULT_MINUTES),
            other => other,
        }),
        Action::StartProgram => {
            call.keep_awake_minutes == Num::Absent || fits_minutes(call.keep_awake_minutes)
        }
    }
}

/// `routineGrantCovers` after the grant is parsed: the first failing check names the refusal.
fn covers(grant: &Grant, spec: &str, call: &Call, now_s: i64) -> Result<(), &'static str> {
    if grant.spec_hash != spec {
        return Err(REASON_SPEC_CHANGED);
    }
    if now_s < grant.created_at {
        return Err(REASON_NOT_YET_VALID);
    }
    if now_s >= grant.expires_at {
        return Err(REASON_EXPIRED);
    }
    if call.desktop {
        return Err(REASON_ACTION_NOT_COVERED);
    }
    if !grant.commands.iter().any(|c| entry_covers(c, call)) {
        return Err(REASON_COMMAND_NOT_GRANTED);
    }
    if fits_wall_clock(grant, call) {
        Ok(())
    } else {
        Err(REASON_LIMIT_EXCEEDED)
    }
}

/// The refusal reason for one command-running call of a routine's run, or `None` when the routine's
/// grant covers it. `facts` is what the store read for the task's routine (`None`: no such
/// routine); `agent_id` is the proposing agent.
#[must_use]
pub fn refusal(
    facts: Option<&RoutineGrantFacts>,
    agent_id: &str,
    action: CommandAction,
    arguments: &Value,
) -> Option<&'static str> {
    // A grant is the routine's agent's: any other agent's task naming this routine has none.
    let Some(facts) = facts.filter(|f| f.agent_id == agent_id) else {
        return Some(REASON_MISSING);
    };
    let Some(stored) = facts.grant.as_ref() else {
        return Some(REASON_MISSING);
    };
    if stored.revoked_at.is_some() {
        return Some(REASON_REVOKED);
    }
    let Some(grant) = parse_grant(stored) else {
        return Some(REASON_UNREADABLE);
    };
    let spec = spec_hash(
        &facts.agent_id,
        &facts.kind,
        facts.event_filter.as_ref(),
        &facts.prompt,
    );
    let CommandAction::Grantable(action) = action else {
        // Root is never granted; the time and spec checks still come first, as in the contract.
        return Some(
            first_failure(&grant, &spec, facts.now_s).unwrap_or(REASON_ACTION_NOT_COVERED),
        );
    };
    let Some(call) = Call::from_arguments(action, arguments) else {
        return Some(
            first_failure(&grant, &spec, facts.now_s).unwrap_or(REASON_COMMAND_NOT_GRANTED),
        );
    };
    covers(&grant, &spec, &call, facts.now_s).err()
}

/// The spec or time refusal of `grant`, if any.
fn first_failure(grant: &Grant, spec: &str, now_s: i64) -> Option<&'static str> {
    if grant.spec_hash != spec {
        Some(REASON_SPEC_CHANGED)
    } else if now_s < grant.created_at {
        Some(REASON_NOT_YET_VALID)
    } else if now_s >= grant.expires_at {
        Some(REASON_EXPIRED)
    } else {
        None
    }
}

/// Every reason the stage can give, for the tests that keep the worker's hints in step.
#[must_use]
pub fn reasons() -> BTreeSet<&'static str> {
    BTreeSet::from([
        REASON_SPEC_CHANGED,
        REASON_NOT_YET_VALID,
        REASON_EXPIRED,
        REASON_ACTION_NOT_COVERED,
        REASON_COMMAND_NOT_GRANTED,
        REASON_LIMIT_EXCEEDED,
        REASON_MISSING,
        REASON_REVOKED,
        REASON_UNREADABLE,
        REASON_ORIGIN_UNRESOLVED,
    ])
}
