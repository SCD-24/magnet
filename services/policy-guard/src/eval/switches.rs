use super::{finish, run_stages, Decision, EvalCtx, JudgeResult, Outcome, Stage};
use crate::config::GateMode;

pub const REASON_SKIP_ALL_LIFTED: &str = "skip_all_lifted";
pub const REASON_AGENT_SKIP_ALL_LIFTED: &str = "agent_skip_all_lifted";
pub const REASON_AGENT_OVERRIDE_LIFTED: &str = "agent_override_lifted";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GateSwitches {
    pub skip_all: bool,
    pub agent_skip_all: bool,
    pub agent_override: bool,
}

impl GateSwitches {
    #[must_use]
    pub fn skips_all(self) -> bool {
        self.skip_all || self.agent_skip_all
    }

    #[must_use]
    pub fn lifts_gate(self) -> bool {
        self.skips_all() || self.agent_override
    }
}

#[must_use]
pub fn approved<'a>(ctx: &EvalCtx<'a>) -> EvalCtx<'a> {
    EvalCtx {
        approved: true,
        ..*ctx
    }
}

#[must_use]
pub fn waits_for_judge(modes: (GateMode, GateMode), ctx: &EvalCtx<'_>) -> bool {
    let stage = run_stages(modes.0, modes.1, &approved(ctx));
    matches!(stage, Stage::NeedsJudge(_))
}

#[must_use]
pub fn skip_all_decision(
    modes: (GateMode, GateMode),
    ctx: &EvalCtx<'_>,
    judge: Option<JudgeResult>,
    gate_stopped: bool,
    switches: GateSwitches,
) -> Decision {
    let decided = staged(modes, &approved(ctx), judge);
    let asked = gate_stopped || staged(modes, ctx, judge).outcome == Outcome::Ask;
    mark_lifted(decided, asked, switches)
}

fn staged(modes: (GateMode, GateMode), ctx: &EvalCtx<'_>, judge: Option<JudgeResult>) -> Decision {
    match run_stages(modes.0, modes.1, ctx) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => {
            let judge = judge.unwrap_or(JudgeResult::Unavailable);
            finish(modes.0, modes.1, ctx, base, judge)
        }
    }
}

#[must_use]
pub fn lift_hand_off(
    ctx: &EvalCtx<'_>,
    switches: GateSwitches,
    evaluate: impl Fn(&EvalCtx<'_>) -> Decision,
) -> Decision {
    let asked = evaluate(ctx);
    if !switches.skips_all() || asked.outcome != Outcome::Ask {
        return asked;
    }
    mark_lifted(evaluate(&approved(ctx)), true, switches)
}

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
        evaluate_delegate, evaluate_message, AgentMode, Grant, GrantMode, Recipient, RiskClass,
        Rule, RuleMode, Scope,
    };
    use super::*;
    use crate::config::{AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF};
    use JudgeResult as J;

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
    const SKIP_ALLS: [(GateSwitches, &str); 2] = [
        (SKIP_ALL, REASON_SKIP_ALL_LIFTED),
        (AGENT_SKIP_ALL, REASON_AGENT_SKIP_ALL_LIFTED),
    ];
    const MODES: (GateMode, GateMode) = (GateMode::Enforce, GateMode::Off);
    const MCP: &str = "mcp_01HZX_github@1:create_issue";
    const INSTALL: &str = "computer@1:install_packages";
    const START: &str = "computer@1:start_program";
    const SPEND: RiskClass = RiskClass::Spend;
    const IRREVERSIBLE: RiskClass = RiskClass::WriteIrreversible;
    const PROACTIVE: AgentMode = AgentMode::Proactive;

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

    fn grant(mode: GrantMode, limits: Value) -> Grant {
        Grant {
            mode,
            limits,
            actions: Some(crate::eval::every_test_actions()),
        }
    }

    fn ctx<'a>(args: &'a Value, grant: &'a Grant, domains: &'a [String]) -> EvalCtx<'a> {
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
            allowed_domains: domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(grant),
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended: false,
            restart: None,
        }
    }

    fn unswitched(c: &EvalCtx<'_>, judge: JudgeResult) -> Decision {
        staged(MODES, c, Some(judge))
    }

    fn edit<'a>(base: EvalCtx<'a>, change: impl FnOnce(&mut EvalCtx<'a>)) -> EvalCtx<'a> {
        let mut c = base;
        change(&mut c);
        c
    }

    #[test]
    fn either_skip_all_allows_every_ask_and_names_the_switch_the_override_none() {
        let (args, allow, domains) = (json!({}), grant(GrantMode::Allow, Value::Null), domains());
        let approve = grant(GrantMode::Approve, Value::Null);
        let ask = [user_rule(RuleMode::Ask, false)];
        let always = [user_rule(RuleMode::Allow, true)];
        let (desktop, taint) = (json!({"desktop": true}), vec!["web".to_string()]);
        let base = ctx(&args, &allow, &domains);
        let rule = edit(base, |c| c.rules = &ask);
        let always_rule = edit(base, |c| c.rules = &always);
        let install = edit(base, |c| c.tool_ref = INSTALL);
        let start = edit(base, |c| (c.tool_ref, c.arguments) = (START, &desktop));
        let connector = edit(base, |c| (c.tool_ref, c.risk) = (MCP, IRREVERSIBLE));
        let spend = edit(base, |c| c.risk = SPEND);
        let approval = edit(base, |c| c.grant = Some(&approve));
        let tainted = edit(base, |c| c.taint = &taint);
        let tainted_mcp = edit(tainted, |c| c.tool_ref = MCP);
        let cases = [
            ("rule_ask", rule, J::Allow),
            ("judge_ask", base, J::Ask),
            ("judge_unavailable", base, J::Unavailable),
            ("always_ask_rule", always_rule, J::Allow),
            ("always_ask_builtin", install, J::Allow),
            ("always_ask_builtin", start, J::Allow),
            ("always_ask_connector", connector, J::Allow),
            ("spend_requires_approval", spend, J::Allow),
            ("grant_requires_approval", approval, J::Allow),
            ("tainted_input", tainted, J::Allow),
            ("tainted_connector_input", tainted_mcp, J::Allow),
        ];
        for (reason, c, judge) in cases {
            let asked = unswitched(&c, judge);
            assert_eq!(
                (asked.outcome, asked.reason.as_str()),
                (Outcome::Ask, reason)
            );
            for (switches, lifted) in SKIP_ALLS {
                let d = skip_all_decision(MODES, &c, Some(judge), false, switches);
                assert_eq!(
                    (d.outcome, d.reason.as_str()),
                    (Outcome::Allow, lifted),
                    "{reason}"
                );
            }
            assert_eq!(lift_hand_off(&c, OVERRIDE, |c| unswitched(c, judge)), asked);
        }
    }

    #[test]
    fn a_gate_stop_is_lifted_and_a_switch_that_lifted_nothing_leaves_the_reason_alone() {
        let (args, allow, domains) = (json!({}), grant(GrantMode::Allow, Value::Null), domains());
        let c = ctx(&args, &allow, &domains);
        for (switches, lifted) in SKIP_ALLS {
            let stopped = skip_all_decision(MODES, &c, Some(J::Allow), true, switches);
            assert_eq!(stopped, Decision::allow("grant", lifted));
            let passed = skip_all_decision(MODES, &c, Some(J::Allow), false, switches);
            assert_eq!(passed, Decision::allow("grant", "grant_allow"));
        }
        assert!(waits_for_judge(MODES, &c));
        let install = edit(c, |c| c.tool_ref = INSTALL);
        assert!(waits_for_judge(MODES, &install), "approved");
    }

    #[test]
    fn every_block_stands_under_either_skip_all_even_after_a_satisfied_ask() {
        let (args, domains) = (json!({"amount": 11}), domains());
        let allow = grant(GrantMode::Allow, Value::Null);
        let capped = grant(GrantMode::Allow, json!({"per_action_spend_cap": 10.0}));
        let deny = [user_rule(RuleMode::Deny, false)];
        let ask = [user_rule(RuleMode::Ask, false)];
        let always_deny = [user_rule(RuleMode::Allow, true), deny[0].clone()];
        let base = ctx(&args, &allow, &domains);
        let install = edit(base, |c| c.tool_ref = INSTALL);
        let denied = edit(base, |c| c.rules = &deny);
        let over_cap = edit(base, |c| (c.risk, c.grant) = (SPEND, Some(&capped)));
        let proactive = edit(base, |c| (c.mode, c.rules) = (PROACTIVE, &ask));
        let unattended = edit(base, |c| (c.unattended, c.risk) = (true, IRREVERSIBLE));
        let always_denied = edit(base, |c| c.rules = &always_deny);
        let install_denied = edit(install, |c| c.rules = &deny);
        let connector_over_cap = edit(over_cap, |c| c.tool_ref = MCP);
        let held = edit(install, |c| c.control_held_by_user = true);
        let cases = [
            ("rule_deny", denied, J::Allow),
            ("spend_cap_exceeded", over_cap, J::Allow),
            ("judge_block", base, J::Block),
            ("proactive_write_blocked", proactive, J::Allow),
            ("unattended_high_risk", unattended, J::Allow),
            ("rule_deny", always_denied, J::Allow),
            ("rule_deny", install_denied, J::Allow),
            ("spend_cap_exceeded", connector_over_cap, J::Allow),
            ("control_held_by_user", held, J::Allow),
            ("judge_block", install, J::Block),
        ];
        for (reason, c, judge) in cases {
            assert_ne!(unswitched(&c, judge).outcome, Outcome::Allow, "{reason}");
            for (switches, _) in SKIP_ALLS {
                let d = skip_all_decision(MODES, &c, Some(judge), true, switches);
                assert_eq!((d.outcome, d.reason.as_str()), (Outcome::Block, reason));
            }
        }
    }

    #[test]
    fn skip_all_does_not_lift_an_action_the_grant_does_not_list() {
        let (args, domains) = (json!({}), domains());
        let listing = Grant {
            actions: Some(vec!["list".to_string()]),
            ..grant(GrantMode::Allow, Value::Null)
        };
        let always = [user_rule(RuleMode::Allow, true)];
        let base = ctx(&args, &listing, &domains);
        let with_rule = edit(base, |c| c.rules = &always);
        let install = edit(base, |c| c.tool_ref = INSTALL);
        for (name, c) in [
            ("plain", base),
            ("always_ask rule", with_rule),
            ("install", install),
        ] {
            for approved in [false, true] {
                let c = edit(c, |c| c.approved = approved);
                let d = unswitched(&c, J::Allow);
                assert_eq!(d.reason, "action_not_granted", "{name} approved={approved}");
                for (switches, _) in SKIP_ALLS {
                    let d = skip_all_decision(MODES, &c, Some(J::Allow), true, switches);
                    assert_eq!(
                        (d.outcome, d.reason.as_str()),
                        (Outcome::Block, "action_not_granted"),
                        "{name} approved={approved}"
                    );
                }
            }
        }
        let listed = Grant {
            actions: Some(vec!["send".to_string()]),
            ..listing.clone()
        };
        let c = edit(with_rule, |c| c.grant = Some(&listed));
        let d = skip_all_decision(MODES, &c, Some(J::Allow), false, SKIP_ALL);
        assert_eq!(
            (d.outcome, d.reason.as_str()),
            (Outcome::Allow, REASON_SKIP_ALL_LIFTED)
        );
    }

    #[test]
    fn either_skip_all_allows_a_message_or_delegation_an_ask_rule_holds_and_keeps_a_deny() {
        let (args, allow) = (json!({}), grant(GrantMode::Allow, Value::Null));
        let ask = [user_rule(RuleMode::Ask, false)];
        let deny = [user_rule(RuleMode::Deny, false)];
        let (to, targets) = (Recipient::Owned("B"), ["B".to_string()]);
        let message = |c: &EvalCtx<'_>| evaluate_message(c, &to, None);
        let delegate = |c: &EvalCtx<'_>| evaluate_delegate(c, &to, &targets, 0);
        let base = edit(ctx(&args, &allow, &[]), |c| c.grant = None);
        let m = edit(base, |c| {
            (c.tool_ref, c.rules) = (AGENT_MESSAGE_TOOL_REF, &ask);
        });
        let d = edit(base, |c| (c.tool_ref, c.rules) = (DELEGATE_TOOL_REF, &ask));
        let denied = edit(d, |c| c.rules = &deny);
        assert_eq!(
            (message(&m).reason, delegate(&d).reason),
            ("rule_ask".into(), "rule_ask".into())
        );
        for (switches, lifted) in SKIP_ALLS {
            for got in [
                lift_hand_off(&m, switches, message),
                lift_hand_off(&d, switches, delegate),
            ] {
                assert_eq!((got.outcome, got.reason.as_str()), (Outcome::Allow, lifted));
            }
            assert_eq!(
                lift_hand_off(&denied, switches, delegate).reason,
                "rule_deny"
            );
        }
        for switches in [OVERRIDE, GateSwitches::default()] {
            assert_eq!(lift_hand_off(&m, switches, message).reason, "rule_ask");
        }
    }

    fn domains() -> Vec<String> {
        vec!["api.example.com".to_string()]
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
}
