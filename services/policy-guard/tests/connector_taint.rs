//! MCP tool calls and taint: a connector result taints in every gate mode, no approved host and no
//! agent skip-all lifts the taint ASK, and an irreversible or spending call always asks. Pure
//! evaluation, no database.

use policy_guard::config::GateMode;
use policy_guard::eval::gate::DestinationFacts;
use policy_guard::eval::switches::GateSwitches;
use policy_guard::eval::{
    finish, labels_to_write, lift_agent_skip_all, lift_approved_host, run_stages, AgentMode,
    Decision, EvalCtx, Grant, GrantMode, JudgeResult, Outcome, RiskClass, Stage,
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
    }
}

fn allow_grant() -> Grant {
    Grant {
        mode: GrantMode::Allow,
        limits: Value::Null,
    }
}

/// The decision of `risk` for a tainted agent whose grant allows the call, in `mode`.
fn decide(risk: RiskClass, mode: GateMode) -> Decision {
    let (args, grant) = (Value::Null, allow_grant());
    let (taint, domains) = (vec!["web".to_string()], vec![HOST.to_string()]);
    let c = ctx(risk, &args, &grant, &taint, &domains);
    match run_stages(mode, mode, &c) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(mode, mode, &c, base, JudgeResult::Allow),
    }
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
fn an_agent_skip_all_does_not_lift_the_taint_ask_of_an_mcp_write() {
    for mode in ALL_MODES {
        let asked = decide(RiskClass::WriteReversible, mode);
        assert_eq!(
            lift_agent_skip_all(mode, AGENT_SKIP_ALL, asked.clone()),
            asked
        );
    }
}

#[test]
fn an_irreversible_or_spending_mcp_call_always_asks_under_skip_all() {
    for risk in [RiskClass::WriteIrreversible, RiskClass::Spend] {
        for mode in ALL_MODES {
            let asked = decide(risk, mode);
            assert_eq!(asked.outcome, Outcome::Ask, "{risk:?} {mode:?}");
            assert_eq!(asked.reason, "always_ask_connector", "{risk:?} {mode:?}");
            let kept = lift_agent_skip_all(mode, AGENT_SKIP_ALL, asked.clone());
            assert_eq!(kept, asked, "{risk:?} {mode:?}");
        }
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
