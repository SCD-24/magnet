//! What the user's gate switches lift, once the destination gate enforces. Pure: the caller
//! loads the facts and only in enforce mode, so a default [`GateSwitches`] changes nothing.
//!
//! The per-agent override lifts the destination gate. The user's skip-all and an agent's skip-all
//! lift the gate, a judge ask and a plain rule ask; the agent's skip-all also lifts the taint ask
//! of that agent's tool calls ([`super::lift_agent_skip_all`]). Both skip-alls also lift a desktop
//! program start's built-in always-ask, never in an unattended task. Everything else keeps its
//! answer: hard rules (spend limits and grant-level approve among them), deny and always-ask
//! rules, the other built-in always-asks (`install_packages`, an irreversible or spending
//! connector call), proactive mode, a judge block, an unavailable judge, and under the user's
//! skip-all the taint ask.

use super::builtin::lift_desktop_ask;
use super::{
    after_rules, mode_check, Decision, EvalCtx, JudgeResult, Outcome, Stage, STAGE_USER_RULES,
};
use crate::config::GateMode;

/// Reason of an ALLOW that the user's skip-all let through.
pub const REASON_SKIP_ALL_LIFTED: &str = "skip_all_lifted";
/// Reason of an ALLOW that the agent's skip-all let through.
pub const REASON_AGENT_SKIP_ALL_LIFTED: &str = "agent_skip_all_lifted";
/// Reason of an ALLOW that the agent's override let through.
pub const REASON_AGENT_OVERRIDE_LIFTED: &str = "agent_override_lifted";

/// The user's switches for one agent. The default is all off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GateSwitches {
    /// The user's skip-all.
    pub skip_all: bool,
    /// This agent's skip-all.
    pub agent_skip_all: bool,
    /// This agent's override.
    pub agent_override: bool,
}

impl GateSwitches {
    /// Whether a skip-all, the user's or this agent's, is on.
    #[must_use]
    pub fn skips_all(self) -> bool {
        self.skip_all || self.agent_skip_all
    }

    /// Whether the destination gate is lifted.
    #[must_use]
    pub fn lifts_gate(self) -> bool {
        self.skips_all() || self.agent_override
    }
}

/// Lifts a desktop program start's built-in ask, then a plain rule ask, under a skip-all; the bool
/// says it did. The gate modes are forwarded so a lifted computer write keeps the same taint
/// exemption as the stages that produced `stage`.
#[must_use]
pub fn lift_rule_ask(
    gate_mode: GateMode,
    vm_gate: GateMode,
    ctx: &EvalCtx<'_>,
    stage: Stage,
    switches: GateSwitches,
) -> (Stage, bool) {
    let (stage, desktop) = lift_desktop_ask(gate_mode, vm_gate, ctx, stage, switches.skips_all());
    let rule_ask = matches!(&stage, Stage::Done(d) if d.outcome == Outcome::Ask && d.stage == STAGE_USER_RULES);
    if !switches.skips_all() || !rule_ask {
        return (stage, desktop);
    }
    if let Some(blocked) = mode_check(ctx) {
        return (Stage::Done(blocked), false);
    }
    (after_rules(gate_mode, vm_gate, ctx), true)
}

/// Lifts a judge ask under a skip-all; the bool says it did.
#[must_use]
pub fn lift_judge_ask(judge: JudgeResult, switches: GateSwitches) -> (JudgeResult, bool) {
    if switches.skips_all() && judge == JudgeResult::Ask {
        return (JudgeResult::Allow, true);
    }
    (judge, false)
}

/// Names the switch on an ALLOW it let through; any other decision is returned unchanged. The
/// user's skip-all is named first, then the agent's, then the override.
#[must_use]
pub fn mark_lifted(decision: Decision, lifted: bool, switches: GateSwitches) -> Decision {
    if !lifted || decision.outcome != Outcome::Allow {
        return decision;
    }
    let reason = if switches.skip_all {
        REASON_SKIP_ALL_LIFTED
    } else if switches.agent_skip_all {
        REASON_AGENT_SKIP_ALL_LIFTED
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
        finish, lift_agent_skip_all, run_stages, AgentMode, Grant, GrantMode, RiskClass, Rule,
        RuleMode, Scope, REASON_AGENT_SKIP_ALL_TAINT_LIFTED, STAGE_ALWAYS_ASK, STAGE_GRANT,
        STAGE_HARD, STAGE_JUDGE, STAGE_MODE, STAGE_TAINT,
    };
    use super::*;
    use crate::config::GateMode;

    const SKIP_ALL: GateSwitches = GateSwitches {
        skip_all: true,
        agent_skip_all: false,
        agent_override: false,
    };
    const AGENT_SKIP_ALL: GateSwitches = GateSwitches {
        skip_all: false,
        agent_skip_all: true,
        agent_override: false,
    };
    const OVERRIDE: GateSwitches = GateSwitches {
        skip_all: false,
        agent_skip_all: false,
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
    fn either_skip_all_lifts_a_plain_rule_ask_to_the_judge_but_the_override_does_not() {
        let (args, grant, domains) = (json!({}), allow_grant(), domains());
        let rules = [user_rule(RuleMode::Ask, false)];
        let mut c = ctx(&args, &grant, &rules);
        c.allowed_domains = &domains;
        for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
            let (stage, lifted) = lifted_stage(&c, switches);
            assert!(matches!(stage, Stage::NeedsJudge(_)), "{stage:?}");
            assert!(lifted);
        }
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
        for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
            let (stage, lifted) = lifted_stage(&c, switches);
            let Stage::Done(d) = stage else {
                panic!("{stage:?}")
            };
            assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Block, STAGE_MODE));
            assert!(!lifted);
        }
    }

    /// `case`, tainted, reaches the same decision under either skip-all, with nothing lifted, and
    /// the agent's taint lift leaves that decision alone.
    fn assert_kept(case: EvalCtx<'_>, outcome: Outcome, stage_name: &str) {
        let (domains, taint) = (domains(), vec!["web".to_string()]);
        let c = EvalCtx {
            allowed_domains: &domains,
            taint: &taint,
            ..case
        };
        for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
            let (stage, lifted) = lifted_stage(&c, switches);
            let Stage::Done(d) = stage else {
                panic!("{stage:?}")
            };
            assert_eq!((d.outcome, d.stage.as_str()), (outcome, stage_name));
            assert!(!lifted);
            assert_eq!(
                lift_agent_skip_all(GateMode::Enforce, switches, d.clone()),
                d
            );
        }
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
    fn skip_all_keeps_the_install_packages_always_ask() {
        let (allow, desktop) = (allow_grant(), json!({"desktop": true}));
        let install = EvalCtx {
            tool_ref: "computer@1:install_packages",
            ..ctx(&desktop, &allow, &[])
        };
        assert_kept(install, Outcome::Ask, STAGE_ALWAYS_ASK);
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
    fn only_a_judge_ask_under_either_skip_all_is_lifted() {
        for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
            let lifted = lift_judge_ask(JudgeResult::Ask, switches);
            assert_eq!(lifted, (JudgeResult::Allow, true));
        }
        for (judge, switches) in [
            (JudgeResult::Ask, OVERRIDE),
            (JudgeResult::Ask, GateSwitches::default()),
            (JudgeResult::Block, SKIP_ALL),
            (JudgeResult::Block, AGENT_SKIP_ALL),
            (JudgeResult::Unavailable, SKIP_ALL),
            (JudgeResult::Unavailable, AGENT_SKIP_ALL),
            (JudgeResult::Allow, SKIP_ALL),
        ] {
            assert_eq!(lift_judge_ask(judge, switches), (judge, false), "{judge:?}");
        }
    }

    #[test]
    fn every_switch_lifts_the_gate_and_none_is_off() {
        for switches in [SKIP_ALL, AGENT_SKIP_ALL, OVERRIDE] {
            assert!(switches.lifts_gate(), "{switches:?}");
        }
        assert!(SKIP_ALL.skips_all() && AGENT_SKIP_ALL.skips_all());
        assert!(!OVERRIDE.skips_all());
        assert!(!GateSwitches::default().lifts_gate());
    }

    #[test]
    fn the_reason_names_the_switch_only_on_an_allow_it_let_through() {
        let allow = || Decision::allow("grant", "grant_allow");
        let user_and_agent = GateSwitches {
            skip_all: true,
            agent_skip_all: true,
            agent_override: true,
        };
        let agent_both = GateSwitches {
            agent_override: true,
            ..AGENT_SKIP_ALL
        };
        for (switches, reason) in [
            (SKIP_ALL, REASON_SKIP_ALL_LIFTED),
            (AGENT_SKIP_ALL, REASON_AGENT_SKIP_ALL_LIFTED),
            (OVERRIDE, REASON_AGENT_OVERRIDE_LIFTED),
            (user_and_agent, REASON_SKIP_ALL_LIFTED),
            (agent_both, REASON_AGENT_SKIP_ALL_LIFTED),
        ] {
            assert_eq!(mark_lifted(allow(), true, switches).reason, reason);
            assert_eq!(mark_lifted(allow(), false, switches), allow());
        }
        let ask = Decision::ask("taint", "tainted_input");
        assert_eq!(mark_lifted(ask.clone(), true, SKIP_ALL), ask);
        let block = Decision::block("judge", "judge_block");
        assert_eq!(mark_lifted(block.clone(), true, SKIP_ALL), block);
    }

    /// A tainted write's decision with the judge's `judge`, in enforce.
    fn tainted_decision(judge: JudgeResult) -> Decision {
        let (args, grant, domains) = (json!({}), allow_grant(), domains());
        let taint = vec!["web".to_string()];
        let c = EvalCtx {
            allowed_domains: &domains,
            taint: &taint,
            ..ctx(&args, &grant, &[])
        };
        let Stage::NeedsJudge(base) = run_stages(GateMode::Enforce, GateMode::Off, &c) else {
            panic!("a plain write reaches the judge")
        };
        finish(GateMode::Enforce, GateMode::Off, &c, base, judge)
    }

    #[test]
    fn only_the_agent_skip_all_lifts_a_taint_ask_and_only_in_enforce() {
        let asked = tainted_decision(JudgeResult::Allow);
        assert_eq!(asked, Decision::ask(STAGE_TAINT, "tainted_input"));
        let lifted = lift_agent_skip_all(GateMode::Enforce, AGENT_SKIP_ALL, asked.clone());
        let want = Decision::allow(STAGE_TAINT, REASON_AGENT_SKIP_ALL_TAINT_LIFTED);
        assert_eq!(lifted, want);
        for switches in [SKIP_ALL, OVERRIDE, GateSwitches::default()] {
            let kept = lift_agent_skip_all(GateMode::Enforce, switches, asked.clone());
            assert_eq!(kept, asked, "{switches:?}");
        }
        for mode in [GateMode::Off, GateMode::Shadow] {
            let kept = lift_agent_skip_all(mode, AGENT_SKIP_ALL, asked.clone());
            assert_eq!(kept, asked, "{mode:?}");
        }
    }

    #[test]
    fn the_agent_taint_lift_keeps_a_judge_block_an_unavailable_judge_and_every_other_answer() {
        let blocked = tainted_decision(JudgeResult::Block);
        assert_eq!(blocked, Decision::block(STAGE_JUDGE, "judge_block"));
        let down = tainted_decision(JudgeResult::Unavailable);
        assert_eq!(down, Decision::ask(STAGE_JUDGE, "judge_unavailable"));
        for d in [
            blocked,
            down,
            Decision::ask(STAGE_JUDGE, "judge_ask"),
            Decision::ask(STAGE_HARD, "grant_requires_approval"),
            Decision::ask(STAGE_ALWAYS_ASK, "always_ask_builtin"),
            Decision::ask(STAGE_USER_RULES, "rule_ask"),
            Decision::block(STAGE_TAINT, "x"),
            Decision::block(STAGE_MODE, "proactive_write_blocked"),
            Decision::allow(STAGE_GRANT, "grant_allow"),
        ] {
            let kept = lift_agent_skip_all(GateMode::Enforce, AGENT_SKIP_ALL, d.clone());
            assert_eq!(kept, d);
        }
    }
}
