//! MCP tool calls and taint: a connector result taints in every gate mode, no approved host lifts
//! the taint ASK, and an irreversible or spending call always asks; only a skip-all, which counts
//! the call approved, lets either through. Pure evaluation, no database.

use policy_guard::config::GateMode;
use policy_guard::eval::gate::DestinationFacts;
use policy_guard::eval::switches::{skip_all_decision, GateSwitches, REASON_AGENT_SKIP_ALL_LIFTED};
use policy_guard::eval::{
    finish, labels_to_write, lift_approved_host, run_stages, AgentMode, Decision, EvalCtx, Grant,
    GrantMode, JudgeResult, Outcome, RiskClass, Stage,
};
use serde_json::Value;

const MCP_TOOL: &str = "mcp_01HZX_github@1:create_issue";
const HOST: &str = "mcp.example.com";
const ALL_MODES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];
const ALLOWLISTED: DestinationFacts = DestinationFacts {
    allowlisted: true,
    granted: false,
    research_only: false,
};
const AGENT_SKIP_ALL: GateSwitches = GateSwitches {
    skip_all: false,
    agent_skip_all: true,
    agent_override: false,
};

fn ctx<'a>(
    risk: RiskClass,
    args: &'a Value,
    grant: &'a Grant,
    taint: &'a [String],
    domains: &'a [String],
) -> EvalCtx<'a> {
    EvalCtx {
        agent_id: "A",
        tool_ref: MCP_TOOL,
        destination: "https://mcp.example.com/rpc",
        host: Some(HOST),
        arguments: args,
        taint,
        justification: "",
        mode: AgentMode::Normal,
        risk,
        allowed_domains: domains,
        credential_handle: "h1",
        destination_arg: "",
        grant: Some(grant),
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    }
}

fn allow_grant() -> Grant {
    Grant {
        mode: GrantMode::Allow,
        limits: Value::Null,
        actions: Some(every_test_actions()),
    }
}

/// The decision of `risk` for a tainted agent whose grant allows the call, in `mode`, under
/// `switches` when one skips all.
fn decide_under(risk: RiskClass, mode: GateMode, switches: GateSwitches) -> Decision {
    let (args, grant) = (Value::Null, allow_grant());
    let (taint, domains) = (vec!["web".to_string()], vec![HOST.to_string()]);
    let c = ctx(risk, &args, &grant, &taint, &domains);
    if switches.skips_all() {
        return skip_all_decision((mode, mode), &c, Some(JudgeResult::Allow), false, switches);
    }
    match run_stages(mode, mode, &c) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(mode, mode, &c, base, JudgeResult::Allow),
    }
}

/// [`decide_under`] with every switch off.
fn decide(risk: RiskClass, mode: GateMode) -> Decision {
    decide_under(risk, mode, GateSwitches::default())
}

#[test]
fn an_mcp_result_taints_in_every_gate_mode_and_every_risk_class() {
    let args = Value::Null;
    for mode in ALL_MODES {
        for risk in [
            RiskClass::Read,
            RiskClass::WriteReversible,
            RiskClass::WriteIrreversible,
            RiskClass::Spend,
        ] {
            let got = labels_to_write(MCP_TOOL, risk, &args, mode);
            assert_eq!(got, vec!["web".to_string()], "{risk:?} {mode:?}");
        }
    }
}

#[test]
fn a_non_mcp_result_still_taints_only_in_enforce() {
    let args = Value::Null;
    for mode in [GateMode::Off, GateMode::Shadow] {
        let got = labels_to_write("crm@1:lookup", RiskClass::Read, &args, mode);
        assert!(got.is_empty(), "{mode:?}");
    }
}

#[test]
fn a_tainted_reversible_mcp_write_asks_and_an_allowlisted_host_does_not_lift_it() {
    for mode in ALL_MODES {
        let asked = decide(RiskClass::WriteReversible, mode);
        assert_eq!(
            (asked.outcome, asked.stage.as_str()),
            (Outcome::Ask, "taint")
        );
        let args = Value::Null;
        let (grant, taint) = (allow_grant(), vec!["web".to_string()]);
        let domains = vec![HOST.to_string()];
        let c = ctx(RiskClass::WriteReversible, &args, &grant, &taint, &domains);
        let kept = lift_approved_host(mode, &c, &ALLOWLISTED, asked.clone());
        assert_eq!(kept, asked, "{mode:?}");
    }
}

#[test]
fn an_agent_skip_all_lets_a_tainted_mcp_write_through_with_an_audited_reason() {
    let d = decide_under(
        RiskClass::WriteReversible,
        GateMode::Enforce,
        AGENT_SKIP_ALL,
    );
    assert_eq!(
        (d.outcome, d.reason.as_str()),
        (Outcome::Allow, REASON_AGENT_SKIP_ALL_LIFTED)
    );
}

#[test]
fn an_irreversible_or_spending_mcp_call_always_asks_unless_a_skip_all_is_on() {
    for risk in [RiskClass::WriteIrreversible, RiskClass::Spend] {
        for mode in ALL_MODES {
            let asked = decide(risk, mode);
            assert_eq!(asked.outcome, Outcome::Ask, "{risk:?} {mode:?}");
            assert_eq!(asked.reason, "always_ask_connector", "{risk:?} {mode:?}");
        }
        let lifted = decide_under(risk, GateMode::Enforce, AGENT_SKIP_ALL);
        assert_eq!(lifted.outcome, Outcome::Allow, "{risk:?}");
        assert_eq!(lifted.reason, REASON_AGENT_SKIP_ALL_LIFTED, "{risk:?}");
    }
}

#[test]
fn a_read_mcp_call_does_not_hit_the_connector_always_ask() {
    for mode in ALL_MODES {
        let d = decide(RiskClass::Read, mode);
        assert_ne!(d.reason, "always_ask_connector", "{mode:?}");
        assert_eq!(d.outcome, Outcome::Allow, "{mode:?}");
    }
}

/// Every action name these tests propose: a grant without an action list covers none (#830).
fn every_test_actions() -> Vec<String> {
    [
        "fetch",
        "create_issue",
        "lookup",
        "run_job",
        "exec",
        "start_program",
    ]
    .map(String::from)
    .to_vec()
}
