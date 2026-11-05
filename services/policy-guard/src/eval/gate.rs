//! Destination gate: a tool call to a host the user has not allowed asks for approval.
//!
//! It runs on the output of [`super::run_stages`] and only on a decision still waiting for the
//! judge, which puts it after mode and before the judge. A stage that already decided stays
//! decided: an ask or block is tighter, a sandbox ALLOW has no host, and the user-rule ALLOW is the
//! standing rule that counts as allowed. The facts are loaded by the caller, so this stays pure.

use service_kit::host::normalize_host;

use super::{Decision, EvalCtx, RiskClass, Stage};

/// Stage name of the gate.
pub const STAGE_GATE: &str = "destination_gate";
/// Reason of the gate's ASK.
pub const REASON_NOT_ALLOWED: &str = "destination_not_allowed";
/// Reason of the gate's BLOCK in a run nobody attends.
pub const REASON_UNATTENDED: &str = "unattended_destination_not_allowed";

/// What the gate knows about a host for this agent and run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DestinationFacts {
    /// An allowlist entry covers the host.
    pub allowlisted: bool,
    /// A live grant of this agent's run covers the host.
    pub granted: bool,
    /// The agent has no tool that can reach private data.
    pub research_only: bool,
}

/// The normalized host the gate must rule on; `None` when `stage` is not the gate's to change.
#[must_use]
pub fn gated_host(ctx: &EvalCtx<'_>, stage: &Stage) -> Option<String> {
    let waiting = matches!(stage, Stage::NeedsJudge(_)) && !ctx.approved;
    ctx.host.filter(|_| waiting).map(normalize_host)
}

/// Whether grants may satisfy the gate: a high-risk action needs its own approval with step-up
/// every time, so it never uses one.
fn grant_counts(risk: RiskClass) -> bool {
    !matches!(risk, RiskClass::WriteIrreversible | RiskClass::Spend)
}

/// The gate's decision for a host; `None` lets the action go on to the judge. An agent with nothing
/// private to leak reads freely. A run nobody attends fails at once rather than waiting on a human.
#[must_use]
pub fn verdict(ctx: &EvalCtx<'_>, facts: &DestinationFacts) -> Option<Decision> {
    let passes = facts.allowlisted
        || (facts.granted && grant_counts(ctx.risk))
        || (facts.research_only && ctx.risk == RiskClass::Read);
    if passes {
        None
    } else if ctx.unattended {
        Some(Decision::block(STAGE_GATE, REASON_UNATTENDED))
    } else {
        Some(Decision::ask(STAGE_GATE, REASON_NOT_ALLOWED))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::{AgentMode, Outcome};
    use super::*;

    const ALL_RISKS: [RiskClass; 4] = [
        RiskClass::Read,
        RiskClass::WriteReversible,
        RiskClass::WriteIrreversible,
        RiskClass::Spend,
    ];

    fn ctx(risk: RiskClass, unattended: bool) -> EvalCtx<'static> {
        static NULL: Value = Value::Null;
        EvalCtx {
            agent_id: "A",
            tool_ref: "t@1:a",
            destination: "https://Api.Example.com./x",
            host: Some("api.example.com."),
            arguments: &NULL,
            taint: &[],
            justification: "",
            mode: AgentMode::Normal,
            risk,
            allowed_domains: &[],
            credential_handle: "",
            destination_arg: "",
            grant: None,
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended,
        }
    }

    fn outcome(c: &EvalCtx<'_>, facts: DestinationFacts) -> Option<Outcome> {
        verdict(c, &facts).map(|d| d.outcome)
    }

    #[test]
    fn a_new_host_asks_for_every_risk_and_blocks_when_nobody_attends() {
        for risk in ALL_RISKS {
            let none = DestinationFacts::default();
            assert_eq!(outcome(&ctx(risk, false), none), Some(Outcome::Ask));
            assert_eq!(outcome(&ctx(risk, true), none), Some(Outcome::Block));
        }
    }

    #[test]
    fn the_allowlist_passes_every_risk() {
        let facts = DestinationFacts {
            allowlisted: true,
            ..Default::default()
        };
        for risk in ALL_RISKS {
            assert_eq!(outcome(&ctx(risk, true), facts), None);
        }
    }

    #[test]
    fn a_grant_never_passes_a_high_risk_action() {
        let facts = DestinationFacts {
            granted: true,
            ..Default::default()
        };
        assert_eq!(outcome(&ctx(RiskClass::Read, false), facts), None);
        assert_eq!(
            outcome(&ctx(RiskClass::WriteReversible, false), facts),
            None
        );
        for risk in [RiskClass::WriteIrreversible, RiskClass::Spend] {
            assert_eq!(outcome(&ctx(risk, false), facts), Some(Outcome::Ask));
        }
    }

    #[test]
    fn research_only_skips_reads_but_no_write() {
        let facts = DestinationFacts {
            research_only: true,
            ..Default::default()
        };
        assert_eq!(outcome(&ctx(RiskClass::Read, false), facts), None);
        let write = ctx(RiskClass::WriteReversible, false);
        assert_eq!(outcome(&write, facts), Some(Outcome::Ask));
    }

    #[test]
    fn only_an_unapproved_action_waiting_for_the_judge_is_gated() {
        let base = Decision::allow("grant", "grant_allow");
        let (waiting, done) = (Stage::NeedsJudge(base.clone()), Stage::Done(base));
        let c = ctx(RiskClass::Read, false);
        assert_eq!(gated_host(&c, &waiting).as_deref(), Some("api.example.com"));
        assert_eq!(gated_host(&c, &done), None);
        let approved = EvalCtx {
            approved: true,
            ..ctx(RiskClass::Read, false)
        };
        assert_eq!(gated_host(&approved, &waiting), None);
        let no_host = EvalCtx {
            host: None,
            ..ctx(RiskClass::Read, false)
        };
        assert_eq!(gated_host(&no_host, &waiting), None);
    }
}
