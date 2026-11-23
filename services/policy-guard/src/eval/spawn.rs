//! Sub-agent creation (`SPAWN_SUBAGENT`) and the per-action ceiling of a sub-agent's calls.

use serde_json::Value;

use super::{
    apply_taint, mode_check, rules, Decision, EvalCtx, Grant, GrantMode, STAGE_GRANT, STAGE_HARD,
    STAGE_USER_RULES,
};
use crate::config::{AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF, NEVER_GRANTABLE_TO_SUB_AGENTS};

/// Computer actions that drive the one mouse and keyboard: one sub-agent per tree holds them.
pub const DESKTOP_HELD_ACTIONS: &[&str] = &["move", "click", "type", "key", "scroll", "set_value"];

/// Reason: the requested or used tool/action is outside what the parent holds or the ceiling.
pub const REASON_NOT_GRANTED: &str = "sub_agent_tool_not_granted";
/// Reason: the tool/action can never belong to a sub-agent.
pub const REASON_NEVER_GRANTABLE: &str = "sub_agent_never_grantable";
/// Reason: another running sub-agent of the tree holds the desktop.
pub const REASON_DESKTOP_HELD: &str = "desktop_held_by_other_sub_agent";
/// Reason: the root task already created as many sub-agents as it may ever create.
pub const REASON_TOTAL_REACHED: &str = "sub_agent_total_reached";
/// Reason: room work requested a tool a room sub-agent may never hold.
pub const REASON_ROOM_GRANT_REFUSED: &str = "spawn_room_grant_refused";
/// Tool ids a sub-agent started by room work may never hold, whatever the action. A room
/// sub-agent sees only its brief, never the room, so the whole `rooms` tool is refused (read
/// included); it never delegates nor messages, so the delegation and agent-message refs are too.
/// Each entry matches the whole requested tool id, its `@version` part dropped as by
/// [`split_tool_ref`] (the rule the parent's grant lookup uses).
pub const ROOM_SPAWN_REFUSED_TOOLS: &[&str] = &["rooms", DELEGATE_TOOL_REF, AGENT_MESSAGE_TOOL_REF];

/// Limits of a tree of sub-agents.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Deepest sub-agent.
    pub max_depth: i32,
    /// Most running at once under one root task.
    pub max_concurrent: i32,
    /// Most ever created under one root task, whatever their status or depth.
    pub max_total: i32,
}

/// A sub-agent's frozen ceiling.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ceiling {
    /// `(tool_id, actions)`.
    pub tools: Vec<(String, Vec<String>)>,
    /// Skill keys.
    pub skills: Vec<String>,
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map_or_default(|a| {
        a.iter()
            .filter_map(|s| s.as_str().map(str::to_string))
            .collect()
    })
}

fn tool_entries(v: &Value) -> Option<ToolEntries> {
    v.as_array()?
        .iter()
        .map(|e| {
            let id = e.get("tool_id")?.as_str()?.to_string();
            Some((id, strings(e.get("actions")?)))
        })
        .collect()
}

impl Ceiling {
    /// Reads the stored JSON; a malformed ceiling grants nothing.
    #[must_use]
    pub fn from_json(tools: &Value, skills: &Value) -> Self {
        Self {
            tools: tool_entries(tools).unwrap_or_default(),
            skills: strings(skills),
        }
    }

    /// Whether the ceiling lists `tool_id`'s `action`.
    #[must_use]
    pub fn permits(&self, tool_id: &str, action: &str) -> bool {
        self.tools
            .iter()
            .any(|(t, a)| t == tool_id && a.iter().any(|x| x == action))
    }
}

/// `(tool_id, action)` of a tool ref such as `computer@1:click`.
#[must_use]
pub fn split_tool_ref(tool_ref: &str) -> (&str, &str) {
    let tool_id = tool_ref.split('@').next().unwrap_or(tool_ref);
    let action = tool_ref.rsplit_once(':').map_or("", |(_, a)| a);
    (tool_id, action)
}

/// Whether the constant forbids `tool_id`'s `action` (or the bare tool ref `tool_id`).
#[must_use]
pub fn never_grantable(tool_id: &str, action: &str) -> bool {
    NEVER_GRANTABLE_TO_SUB_AGENTS.iter().any(|e| {
        *e == tool_id
            || e.split_once(':')
                .is_some_and(|(t, a)| t == tool_id && (a == "*" || a == action))
    })
}

/// Whether `tool_ref` is a computer action the single desktop hold covers.
#[must_use]
pub fn is_desktop_held(tool_ref: &str) -> bool {
    let (tool, action) = split_tool_ref(tool_ref);
    tool == "computer" && DESKTOP_HELD_ACTIONS.contains(&action)
}

/// A sub-agent's call: within the ceiling, never-grantable excluded, and the parent's current
/// grant for the tool still there. `Some` is a BLOCK.
#[must_use]
pub fn check_call(tool_ref: &str, grant: Option<&Grant>, ceiling: &Ceiling) -> Option<Decision> {
    let (tool, action) = split_tool_ref(tool_ref);
    if never_grantable(tool, action) {
        return Some(Decision::block(STAGE_HARD, REASON_NEVER_GRANTABLE));
    }
    let held = grant.is_some_and(|g| g.mode != GrantMode::Deny);
    (!ceiling.permits(tool, action) || !held)
        .then(|| Decision::block(STAGE_HARD, REASON_NOT_GRANTED))
}

/// What a spawn is checked against.
pub struct SpawnFacts<'a> {
    /// The proposing task is room work: it runs in a room, or its parent task is a room task
    /// (it was delegated out of a room). Room work may spawn, but never grants a tool of
    /// [`ROOM_SPAWN_REFUSED_TOOLS`]; every other rule applies to it as to any task.
    pub in_room: bool,
    /// Depth of the proposing task (0 for a user's task).
    pub parent_depth: i32,
    /// Sub-agents running under the root.
    pub running: i32,
    /// Sub-agents ever created under the root: every status, every depth.
    pub total: i32,
    /// Limits.
    pub limits: Limits,
    /// Whether the proposing agent currently holds a (non-deny) grant covering the tool id's
    /// action (#804: a grant with an action list covers only those actions).
    pub holds: &'a (dyn Fn(&str, &str) -> bool + Sync),
    /// The proposing task's own ceiling when it is a sub-agent's.
    pub parent_ceiling: Option<&'a Ceiling>,
}

/// The requested tools (tool id and its actions) of a spawn.
type ToolEntries = Vec<(String, Vec<String>)>;

/// Whether a requested `tool_id` is a bare tool id: not empty, and without `:` or `@`. Those
/// belong to a tool ref (`tool@version:action`), never to an id: one that carries them would be
/// read as a ref by [`split_tool_ref`] and could name another tool than the grant lookup finds
/// (#804 I2).
fn plain_tool_id(tool_id: &str) -> bool {
    !tool_id.is_empty() && !tool_id.contains([':', '@'])
}

fn parse_request(args: &Value) -> Option<(ToolEntries, Vec<String>)> {
    let tools = tool_entries(args.get("tools")?)?;
    let skills = strings(args.get("skills")?);
    tools
        .iter()
        .all(|(id, _)| plain_tool_id(id))
        .then_some((tools, skills))
}

/// Whether a requested entry names a tool of [`ROOM_SPAWN_REFUSED_TOOLS`], whatever its actions.
fn room_grant_refused(tools: &ToolEntries) -> bool {
    tools
        .iter()
        .any(|(t, _)| ROOM_SPAWN_REFUSED_TOOLS.contains(&split_tool_ref(t).0))
}

/// Whether a requested tool id and action is never grantable. The id is read as a tool ref by
/// [`split_tool_ref`]: its `@version` part is dropped, as the parent's grant lookup drops it, and
/// an action the id itself carries (`rooms@1:post`) is checked too.
fn entry_never_grantable(tool_id: &str, action: &str) -> bool {
    let (tool, own_action) = split_tool_ref(tool_id);
    never_grantable(tool, action) || (!own_action.is_empty() && never_grantable(tool, own_action))
}

/// The reason a requested tool and action is refused: never-grantable, or outside the parent's
/// grants or ceiling.
fn tool_refusal(tools: &ToolEntries, f: &SpawnFacts<'_>) -> Option<&'static str> {
    for (tool, actions) in tools {
        for action in actions {
            if entry_never_grantable(tool, action) {
                return Some(REASON_NEVER_GRANTABLE);
            }
            let in_ceiling = f.parent_ceiling.is_none_or(|c| c.permits(tool, action));
            if !(f.holds)(tool, action) || !in_ceiling {
                return Some(REASON_NOT_GRANTED);
            }
        }
    }
    None
}

/// Hard rules of a spawn; `Some` is terminal.
///
/// In order: depth, total, running count, unparsable arguments, for room work only a requested
/// tool of [`ROOM_SPAWN_REFUSED_TOOLS`] (`spawn_room_grant_refused`), a `repo` that breaks the one
/// repo rule ([`super::workspace::spawn_repo_ok`], the same `spawn_arguments_invalid`), a review
/// spawn (arguments with a `review_id`) outside the reviewer's limits
/// ([`super::reviewer::review_spawn_check`]), never-grantable or ungranted tools, then skills
/// outside the parent's ceiling. Every rule but the room grant rule applies to room work too.
#[must_use]
pub fn check_spawn(args: &Value, f: &SpawnFacts<'_>) -> Option<Decision> {
    let block = |r: &str| Some(Decision::block(STAGE_HARD, r));
    if f.parent_depth.saturating_add(1) > f.limits.max_depth {
        return block("sub_agent_depth_exceeded");
    }
    // The total is checked before the running count: waiting for sub-agents to end lifts the
    // concurrency limit and never the total, so the total is the reason to report when both hold.
    if f.total >= f.limits.max_total {
        return block(REASON_TOTAL_REACHED);
    }
    if f.running >= f.limits.max_concurrent {
        return block("sub_agent_limit_reached");
    }
    let Some((tools, skills)) = parse_request(args) else {
        return block("spawn_arguments_invalid");
    };
    if f.in_room && room_grant_refused(&tools) {
        return block(REASON_ROOM_GRANT_REFUSED);
    }
    if !super::workspace::spawn_repo_ok(args) {
        return block("spawn_arguments_invalid");
    }
    if let Some(d) = super::reviewer::review_spawn_check(args, f.parent_depth > 0) {
        return Some(d);
    }
    if let Some(r) = tool_refusal(&tools, f) {
        return block(r);
    }
    if let Some(c) = f.parent_ceiling {
        if skills.iter().any(|s| !c.skills.contains(s)) {
            return block("sub_agent_skill_not_granted");
        }
    }
    None
}

/// Evaluates a spawn: hard rules (`hard`, from [`check_spawn`]), always-ask, user rules and mode,
/// then taint. No judge and no grant; the default is ALLOW.
///
/// The caller passes the result through [`super::lift_handoff`], so in enforce mode a spawn's
/// taint ASK becomes an ALLOW exactly as a message's or a delegation's does: the child task
/// inherits the parent's taint for its whole run, and the destination gate asks at the child's
/// real side effects.
#[must_use]
pub fn evaluate_spawn(ctx: &EvalCtx<'_>, hard: Option<Decision>) -> Decision {
    if let Some(d) = hard {
        return d;
    }
    if let Some(d) = rules::always_ask(ctx) {
        return d;
    }
    let resolved = rules::resolve(ctx);
    if let Some(d) = rules::tighten(&resolved, ctx.approved).or_else(|| mode_check(ctx)) {
        return d;
    }
    let allow = if resolved == rules::Resolved::Allow {
        Decision::allow(STAGE_USER_RULES, "rule_allow")
    } else {
        Decision::allow(STAGE_GRANT, "spawn_allow")
    };
    apply_taint(ctx, allow)
}

#[cfg(test)]
#[path = "spawn_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "spawn_room_tests.rs"]
mod room_tests;

#[cfg(test)]
#[path = "spawn_catalogue_tests.rs"]
mod catalogue_tests;
