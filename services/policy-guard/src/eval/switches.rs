//! What the user's two gate switches lift, once the destination gate enforces. Pure: the caller
//! loads the facts and only in enforce mode, so a default [`GateSwitches`] changes nothing.
//!
//! The per-agent override lifts the destination gate. Skip-all lifts the gate, a judge ask and a
//! plain rule ask. Everything else keeps its answer: hard rules (spend limits and grant-level
//! approve among them), deny and always-ask rules, built-in always-ask, proactive mode, a judge
//! block, an unavailable judge and the taint ask.

use super::{
    after_rules, mode_check, Decision, EvalCtx, JudgeResult, Outcome, Stage, STAGE_USER_RULES,
};
use crate::config::GateMode;

/// Reason of an ALLOW that skip-all let through.
pub const REASON_SKIP_ALL_LIFTED: &str = "skip_all_lifted";
/// Reason of an ALLOW that the agent's override let through.
pub const REASON_AGENT_OVERRIDE_LIFTED: &str = "agent_override_lifted";

/// The user's switches for one agent. The default is both off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GateSwitches {
    /// The user's skip-all.
    pub skip_all: bool,
    /// This agent's override.
    pub agent_override: bool,
}

impl GateSwitches {
    /// Whether the destination gate is lifted.
    #[must_use]
    pub fn lifts_gate(self) -> bool {
        self.skip_all || self.agent_override
    }
}

/// Lifts a plain rule ask under skip-all; the bool says it did. The gate modes are forwarded so
/// a lifted computer write keeps the same taint exemption as the stages that produced `stage`.
#[must_use]
pub fn lift_rule_ask(
    gate_mode: GateMode,
    vm_gate: GateMode,
    ctx: &EvalCtx<'_>,
    stage: Stage,
    switches: GateSwitches,
) -> (Stage, bool) {
    let rule_ask = matches!(&stage, Stage::Done(d) if d.outcome == Outcome::Ask && d.stage == STAGE_USER_RULES);
    if !switches.skip_all || !rule_ask {
        return (stage, false);
    }
    if let Some(blocked) = mode_check(ctx) {
        return (Stage::Done(blocked), false);
    }
    (after_rules(gate_mode, vm_gate, ctx), true)
}

/// Lifts a judge ask under skip-all; the bool says it did.
#[must_use]
pub fn lift_judge_ask(judge: JudgeResult, switches: GateSwitches) -> (JudgeResult, bool) {
    if switches.skip_all && judge == JudgeResult::Ask {
        return (JudgeResult::Allow, true);
    }
    (judge, false)
}

/// Names the switch on an ALLOW it let through; any other decision is returned unchanged.
#[must_use]
pub fn mark_lifted(decision: Decision, lifted: bool, switches: GateSwitches) -> Decision {
    if !lifted || decision.outcome != Outcome::Allow {
        return decision;
    }
    let reason = if switches.skip_all {
        REASON_SKIP_ALL_LIFTED
    } else {
        REASON_AGENT_OVERRIDE_LIFTED
    };
    Decision {
        reason: reason.to_string(),
        ..decision
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::super::{
        run_stages, AgentMode, Grant, GrantMode, RiskClass, Rule, RuleMode, Scope,
        STAGE_ALWAYS_ASK, STAGE_HARD, STAGE_MODE,
    };
    use super::*;
    use crate::config::GateMode;

    const SKIP_ALL: GateSwitches = GateSwitches {
        skip_all: true,
        agent_override: false,
    };
    const OVERRIDE: GateSwitches = GateSwitches {
        skip_all: false,
        agent_override: true,
    };

    fn user_rule(mode: RuleMode, always_ask: bool) -> Rule {
        Rule {
            scope: Scope::User,
            scope_ref: None,
            conditions: json!({}),
            mode,
            always_ask,
            expired: false,
        }
    }

    fn allow_grant() -> Grant {
        Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
        }
    }

    fn ctx<'a>(args: &'a Value, grant: &'a Grant, rules: &'a [Rule]) -> EvalCtx<'a> {
        EvalCtx {
            agent_id: "A",
            tool_ref: "mail@1:send",
            destination: "https://api.example.com/x",
            host: Some("api.example.com"),
            arguments: args,
            taint: &[],
            justification: "",
            mode: AgentMode::Normal,
            risk: RiskClass::WriteReversible,
            allowed_domains: &[],
            credential_handle: "",
            destination_arg: "",
            grant: Some(grant),
            rules,
            approved: false,
            control_held_by_user: false,
            unattended: false,
        }
    }

    /// The domains every case below is allowed to reach.
    fn domains() -> Vec<String> {
        vec!["api.example.com".to_string()]
    }

    fn lifted_stage(c: &EvalCtx<'_>, switches: GateSwitches) -> (Stage, bool) {
        lift_rule_ask(
            GateMode::Off,
            GateMode::Off,
            c,
            run_stages(GateMode::Off, GateMode::Off, c),
            switches,
        )
    }

    #[test]
    fn skip_all_lifts_a_plain_rule_ask_to_the_judge_but_the_override_does_not() {
        let (args, grant, domains) = (json!({}), allow_grant(), domains());
        let rules = [user_rule(RuleMode::Ask, false)];
        let mut c = ctx(&args, &grant, &rules);
        c.allowed_domains = &domains;
        let (stage, lifted) = lifted_stage(&c, SKIP_ALL);
        assert!(matches!(stage, Stage::NeedsJudge(_)), "{stage:?}");
        assert!(lifted);
        let (stage, lifted) = lifted_stage(&c, OVERRIDE);
        let Stage::Done(d) = stage else {
            panic!("{stage:?}")
        };
        assert_eq!(
            (d.outcome, d.stage.as_str()),
            (Outcome::Ask, STAGE_USER_RULES)
        );
        assert!(!lifted);
    }

    #[test]
    fn a_lifted_rule_ask_in_a_proactive_task_still_meets_the_read_only_limit() {
        let (args, grant, domains) = (json!({}), allow_grant(), domains());
        let rules = [user_rule(RuleMode::Ask, false)];
        let mut c = ctx(&args, &grant, &rules);
        c.allowed_domains = &domains;
        c.mode = AgentMode::Proactive;
        let (stage, lifted) = lifted_stage(&c, SKIP_ALL);
        let Stage::Done(d) = stage else {
            panic!("{stage:?}")
        };
        assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Block, STAGE_MODE));
        assert!(!lifted);
    }

    /// `case` reaches the same decision under skip-all, with nothing lifted.
    fn assert_kept(case: EvalCtx<'_>, outcome: Outcome, stage_name: &str) {
        let domains = domains();
        let c = EvalCtx {
            allowed_domains: &domains,
            ..case
        };
        let (stage, lifted) = lifted_stage(&c, SKIP_ALL);
        let Stage::Done(d) = stage else {
            panic!("{stage:?}")
        };
        assert_eq!((d.outcome, d.stage.as_str()), (outcome, stage_name));
        assert!(!lifted);
    }

    #[test]
    fn skip_all_keeps_always_ask_and_deny_rules() {
        let (args, allow) = (json!({}), allow_grant());
        let always = [user_rule(RuleMode::Allow, true)];
        assert_kept(ctx(&args, &allow, &always), Outcome::Ask, STAGE_ALWAYS_ASK);
        let deny = [user_rule(RuleMode::Deny, false)];
        assert_kept(ctx(&args, &allow, &deny), Outcome::Block, STAGE_USER_RULES);
    }

    #[test]
    fn skip_all_keeps_grant_approve_and_spend_limits() {
        let (args, allow) = (json!({"amount": 11}), allow_grant());
        let approve = Grant {
            mode: GrantMode::Approve,
            limits: Value::Null,
        };
        assert_kept(ctx(&args, &approve, &[]), Outcome::Ask, STAGE_HARD);
        let capped = Grant {
            mode: GrantMode::Allow,
            limits: json!({"per_action_spend_cap": 10.0}),
        };
        let spend = |grant| EvalCtx {
            risk: RiskClass::Spend,
            ..ctx(&args, grant, &[])
        };
        assert_kept(spend(&capped), Outcome::Block, STAGE_HARD);
        assert_kept(spend(&allow), Outcome::Ask, STAGE_HARD);
    }

    #[test]
    fn only_a_judge_ask_under_skip_all_is_lifted() {
        let lifted = lift_judge_ask(JudgeResult::Ask, SKIP_ALL);
        assert_eq!(lifted, (JudgeResult::Allow, true));
        for (judge, switches) in [
            (JudgeResult::Ask, OVERRIDE),
            (JudgeResult::Ask, GateSwitches::default()),
            (JudgeResult::Block, SKIP_ALL),
            (JudgeResult::Unavailable, SKIP_ALL),
            (JudgeResult::Allow, SKIP_ALL),
        ] {
            assert_eq!(lift_judge_ask(judge, switches), (judge, false), "{judge:?}");
        }
    }

    #[test]
    fn either_switch_lifts_the_gate_and_none_is_off() {
        assert!(SKIP_ALL.lifts_gate());
        assert!(OVERRIDE.lifts_gate());
        assert!(!GateSwitches::default().lifts_gate());
    }

    #[test]
    fn the_reason_names_the_switch_only_on_an_allow_it_let_through() {
        let allow = || Decision::allow("grant", "grant_allow");
        let both = GateSwitches {
            skip_all: true,
            agent_override: true,
        };
        for (switches, reason) in [
            (SKIP_ALL, REASON_SKIP_ALL_LIFTED),
            (OVERRIDE, REASON_AGENT_OVERRIDE_LIFTED),
            (both, REASON_SKIP_ALL_LIFTED),
        ] {
            assert_eq!(mark_lifted(allow(), true, switches).reason, reason);
            assert_eq!(mark_lifted(allow(), false, switches), allow());
        }
        let ask = Decision::ask("taint", "tainted_input");
        assert_eq!(mark_lifted(ask.clone(), true, SKIP_ALL), ask);
        let block = Decision::block("judge", "judge_block");
        assert_eq!(mark_lifted(block.clone(), true, SKIP_ALL), block);
    }
}
