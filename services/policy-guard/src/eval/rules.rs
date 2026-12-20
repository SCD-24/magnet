use super::builtin;
use super::matcher::{conditions_match, glob_match, Target};
use super::tool_ref::parse_tool_ref;
use super::{Decision, EvalCtx, Rule, RuleMode, Scope, STAGE_ALWAYS_ASK, STAGE_USER_RULES};

#[derive(Debug, PartialEq, Eq)]
pub enum Resolved {
    Deny,
    Ask,
    Allow,
    NoMatch,
}

fn tool_id(tool_ref: &str) -> &str {
    parse_tool_ref(tool_ref).map_or(tool_ref, |(tool_id, _, _)| tool_id)
}

fn scope_applies(ctx: &EvalCtx<'_>, rule: &Rule) -> bool {
    let reference = rule.scope_ref.as_deref().unwrap_or_default();
    match rule.scope {
        Scope::User => true,
        Scope::Agent => reference == ctx.agent_id,
        Scope::Tool => reference == tool_id(ctx.tool_ref) || glob_match(reference, ctx.tool_ref),
    }
}

fn applies(ctx: &EvalCtx<'_>, rule: &Rule) -> bool {
    if rule.expired || !scope_applies(ctx, rule) {
        return false;
    }
    let target = Target {
        tool_ref: ctx.tool_ref,
        host: ctx.host,
        arguments: ctx.arguments,
    };
    conditions_match(&rule.conditions, &target)
        .unwrap_or(rule.mode != RuleMode::Allow || rule.always_ask)
}

fn specificity(scope: Scope) -> u8 {
    match scope {
        Scope::Tool => 2,
        Scope::Agent => 1,
        Scope::User => 0,
    }
}

pub(super) fn always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if let Some(d) = builtin::always_ask(ctx) {
        return Some(d);
    }
    let hit = ctx.rules.iter().any(|r| r.always_ask && applies(ctx, r));
    (hit && !ctx.approved).then(|| Decision::ask(STAGE_ALWAYS_ASK, "always_ask_rule"))
}

pub(super) fn resolve(ctx: &EvalCtx<'_>) -> Resolved {
    let hits: Vec<&Rule> = ctx.rules.iter().filter(|r| applies(ctx, r)).collect();
    if hits.iter().any(|r| r.mode == RuleMode::Deny) {
        return Resolved::Deny;
    }
    match hits
        .iter()
        .max_by_key(|r| (specificity(r.scope), r.mode == RuleMode::Ask))
    {
        Some(r) if r.mode == RuleMode::Ask => Resolved::Ask,
        Some(_) => Resolved::Allow,
        None => Resolved::NoMatch,
    }
}

pub(super) fn tighten(resolved: &Resolved, approved: bool) -> Option<Decision> {
    match resolved {
        Resolved::Deny => Some(Decision::block(STAGE_USER_RULES, "rule_deny")),
        Resolved::Ask if !approved => Some(Decision::ask(STAGE_USER_RULES, "rule_ask")),
        _ => None,
    }
}
