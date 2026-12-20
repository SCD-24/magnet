use serde_json::Value;

use super::tool_ref::parse_tool_ref;
use super::{
    apply_taint, mode_check, rules, Decision, EvalCtx, Grant, GrantMode, STAGE_GRANT, STAGE_HARD,
    STAGE_USER_RULES,
};
use crate::config::{AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF, NEVER_GRANTABLE_TO_SUB_AGENTS};

pub const DESKTOP_HELD_ACTIONS: &[&str] = &["move", "click", "type", "key", "scroll", "set_value"];

pub const REASON_NOT_GRANTED: &str = "sub_agent_tool_not_granted";
pub const REASON_NEVER_GRANTABLE: &str = "sub_agent_never_grantable";
pub const REASON_DESKTOP_HELD: &str = "desktop_held_by_other_sub_agent";
pub const REASON_TOTAL_REACHED: &str = "sub_agent_total_reached";
pub const REASON_ROOM_GRANT_REFUSED: &str = "spawn_room_grant_refused";
pub const ROOM_SPAWN_REFUSED_TOOLS: &[&str] = &["rooms", DELEGATE_TOOL_REF, AGENT_MESSAGE_TOOL_REF];

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_depth: i32,
    pub max_concurrent: i32,
    pub max_total: i32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ceiling {
    pub tools: Vec<(String, Vec<String>)>,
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
    #[must_use]
    pub fn from_json(tools: &Value, skills: &Value) -> Self {
        Self {
            tools: tool_entries(tools).unwrap_or_default(),
            skills: strings(skills),
        }
    }

    #[must_use]
    pub fn permits(&self, tool_id: &str, action: &str) -> bool {
        self.tools
            .iter()
            .any(|(t, a)| t == tool_id && a.iter().any(|x| x == action))
    }
}

#[must_use]
pub fn never_grantable(tool_id: &str, action: &str) -> bool {
    NEVER_GRANTABLE_TO_SUB_AGENTS.iter().any(|e| {
        *e == tool_id
            || e.split_once(':')
                .is_some_and(|(t, a)| t == tool_id && (a == "*" || a == action))
    })
}

#[must_use]
pub fn is_desktop_held(tool_ref: &str) -> bool {
    parse_tool_ref(tool_ref).is_some_and(|(tool, _, action)| {
        tool == "computer" && DESKTOP_HELD_ACTIONS.contains(&action)
    })
}

#[must_use]
pub fn check_call(tool_ref: &str, grant: Option<&Grant>, ceiling: &Ceiling) -> Option<Decision> {
    let Some((tool, _, action)) = parse_tool_ref(tool_ref) else {
        let reason = if never_grantable(tool_ref, "") {
            REASON_NEVER_GRANTABLE
        } else {
            REASON_NOT_GRANTED
        };
        return Some(Decision::block(STAGE_HARD, reason));
    };
    if never_grantable(tool, action) {
        return Some(Decision::block(STAGE_HARD, REASON_NEVER_GRANTABLE));
    }
    let held = grant.is_some_and(|g| g.mode != GrantMode::Deny);
    (!ceiling.permits(tool, action) || !held)
        .then(|| Decision::block(STAGE_HARD, REASON_NOT_GRANTED))
}

pub struct SpawnFacts<'a> {
    pub in_room: bool,
    pub parent_depth: i32,
    pub running: i32,
    pub total: i32,
    pub limits: Limits,
    pub holds: &'a (dyn Fn(&str, &str) -> bool + Sync),
    pub parent_ceiling: Option<&'a Ceiling>,
}

type ToolEntries = Vec<(String, Vec<String>)>;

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

fn room_grant_refused(tools: &ToolEntries) -> bool {
    tools
        .iter()
        .any(|(t, _)| ROOM_SPAWN_REFUSED_TOOLS.contains(&t.as_str()))
}

fn tool_refusal(tools: &ToolEntries, f: &SpawnFacts<'_>) -> Option<&'static str> {
    for (tool, actions) in tools {
        for action in actions {
            if never_grantable(tool, action) {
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

#[must_use]
pub fn check_spawn(args: &Value, f: &SpawnFacts<'_>) -> Option<Decision> {
    let block = |r: &str| Some(Decision::block(STAGE_HARD, r));
    if f.parent_depth.saturating_add(1) > f.limits.max_depth {
        return block("sub_agent_depth_exceeded");
    }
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
