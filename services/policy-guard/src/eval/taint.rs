//! What taint does to a decision: the ASK on non-READ actions, and, once the destination gate
//! enforces, the lift of that ASK on agent hand-offs and on reversible writes to a host the gate
//! already decided, and taint's exit from the judge's input. Off and shadow never lift. Taint itself
//! stays on the action for provenance.

use service_kit::host::normalize_host;

use super::gate::DestinationFacts;
use super::rooms::ROOMS_POST_TOOL_REF;
use super::{
    Decision, EvalCtx, Outcome, RiskClass, INTERNAL_COMPUTER_DESTINATION,
    INTERNAL_FILES_DESTINATION, INTERNAL_SECRETS_DESTINATION, STAGE_TAINT,
};
use crate::config::GateMode;

/// Reason of a tainted hand-off allowed because the destination gate enforces.
pub const REASON_HANDOFF_LIFTED: &str = "handoff_taint_lifted";
/// Reason of a tainted reversible write allowed because the gate already decided its host.
pub const REASON_TAINT_LIFTED_APPROVED_HOST: &str = "taint_lifted_approved_host";

/// Whether the action is a `WriteReversible` on one of the destinations exempt from the taint ASK:
/// `internal:files`, `internal:computer` or `internal:secrets` (a request only creates a pending
/// row the user fills).
fn is_taint_exempt(ctx: &EvalCtx<'_>) -> bool {
    ctx.risk == RiskClass::WriteReversible
        && matches!(
            ctx.destination,
            INTERNAL_FILES_DESTINATION
                | INTERNAL_COMPUTER_DESTINATION
                | INTERNAL_SECRETS_DESTINATION
        )
}

/// Taint tightens a non-READ ALLOW to ASK unless the action is approved. The narrow exemptions are
/// a `WriteReversible` action on `internal:files` and on `internal:computer`, which stay ALLOW. The
/// computer exemption is a user decision: `internal:computer` is the agent's own sandboxed VM, and
/// its internet egress still goes through the Egress Proxy. When unapproved, irreversible writes
/// (including `files@1:delete`), spend, other `internal:*` destinations and external destinations
/// ask: taint tracking can miss a path, and a future internal tool must not reopen the hole.
#[must_use]
pub fn apply_taint(ctx: &EvalCtx<'_>, d: Decision) -> Decision {
    if d.outcome == Outcome::Allow
        && !ctx.approved
        && !ctx.taint.is_empty()
        && ctx.risk != RiskClass::Read
    {
        if is_taint_exempt(ctx) {
            return d;
        }
        return Decision::ask(STAGE_TAINT, "tainted_input");
    }
    d
}

/// Lifts a hand-off's taint ASK to ALLOW when the gate enforces; every other decision (a block, a
/// deny, a rule or always-ask ASK) is returned unchanged. Agent messages and delegations come
/// through here, and `rooms@1:post` through [`lift_room_post`]. A tool call to a host keeps its
/// taint ASK unless [`lift_approved_host`] lifts it.
#[must_use]
pub fn lift_handoff(gate_mode: GateMode, d: Decision) -> Decision {
    let taint_ask = d.outcome == Outcome::Ask && d.stage == STAGE_TAINT;
    if gate_mode == GateMode::Enforce && taint_ask {
        return Decision::allow(STAGE_TAINT, REASON_HANDOFF_LIFTED);
    }
    d
}

/// Lifts the taint ASK of `rooms@1:post` as [`lift_handoff`] does: a post is a hand-off with no
/// host. Every other tool call, and every other decision on the post, is returned unchanged.
#[must_use]
pub fn lift_room_post(gate_mode: GateMode, ctx: &EvalCtx<'_>, d: Decision) -> Decision {
    if ctx.tool_ref == ROOMS_POST_TOOL_REF {
        return lift_handoff(gate_mode, d);
    }
    d
}

/// The normalized host whose facts decide whether a taint ASK lifts; `None` when nothing could lift
/// it: another mode, another stage, a risk above a reversible write, or no real host.
#[must_use]
pub fn taint_lift_host(gate_mode: GateMode, ctx: &EvalCtx<'_>, d: &Decision) -> Option<String> {
    let taint_ask = d.outcome == Outcome::Ask && d.stage == STAGE_TAINT;
    let liftable =
        gate_mode == GateMode::Enforce && taint_ask && ctx.risk == RiskClass::WriteReversible;
    ctx.host.filter(|_| liftable).map(normalize_host)
}

/// Lifts a reversible write's taint ASK to ALLOW when an allowlist entry or a live grant covers its
/// host; every other decision is returned unchanged. The facts say nothing of the user's switches,
/// so a host that passed only by a switch keeps its ASK.
#[must_use]
pub fn lift_approved_host(
    gate_mode: GateMode,
    ctx: &EvalCtx<'_>,
    facts: &DestinationFacts,
    d: Decision,
) -> Decision {
    let liftable = taint_lift_host(gate_mode, ctx, &d).is_some();
    if liftable && (facts.allowlisted || facts.granted) {
        return Decision::allow(STAGE_TAINT, REASON_TAINT_LIFTED_APPROVED_HOST);
    }
    d
}

/// The taint labels the judge sees: none when the gate enforces, otherwise all of them.
#[must_use]
pub fn judge_taint(gate_mode: GateMode, taint: &[String]) -> Vec<String> {
    if gate_mode == GateMode::Enforce {
        return Vec::new();
    }
    taint.to_vec()
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::{AgentMode, STAGE_GRANT, STAGE_HARD};
    use super::*;

    const ALLOWLISTED: DestinationFacts = DestinationFacts {
        allowlisted: true,
        granted: false,
        research_only: false,
    };
    const GRANTED: DestinationFacts = DestinationFacts {
        allowlisted: false,
        granted: true,
        research_only: false,
    };

    fn ctx(risk: RiskClass, host: Option<&'static str>) -> EvalCtx<'static> {
        static NULL: Value = Value::Null;
        EvalCtx {
            agent_id: "A",
            tool_ref: "mail@1:send",
            destination: "https://Api.Example.com./x",
            host,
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
            unattended: false,
        }
    }

    fn taint_ask() -> Decision {
        Decision::ask(STAGE_TAINT, "tainted_input")
    }

    const HOST: Option<&str> = Some("Api.Example.com.");

    #[test]
    fn enforce_lifts_a_reversible_write_to_an_approved_host() {
        let c = ctx(RiskClass::WriteReversible, HOST);
        for facts in [ALLOWLISTED, GRANTED] {
            let d = lift_approved_host(GateMode::Enforce, &c, &facts, taint_ask());
            assert_eq!(
                d,
                Decision::allow(STAGE_TAINT, REASON_TAINT_LIFTED_APPROVED_HOST)
            );
        }
        let host = taint_lift_host(GateMode::Enforce, &c, &taint_ask());
        assert_eq!(host.as_deref(), Some("api.example.com"));
    }

    fn assert_kept(mode: GateMode, c: &EvalCtx<'_>, facts: DestinationFacts) {
        assert_eq!(
            lift_approved_host(mode, c, &facts, taint_ask()),
            taint_ask()
        );
    }

    #[test]
    fn no_fact_no_lift_and_research_only_is_no_fact() {
        let facts = DestinationFacts {
            research_only: true,
            ..DestinationFacts::default()
        };
        let c = ctx(RiskClass::WriteReversible, HOST);
        assert_kept(GateMode::Enforce, &c, facts);
    }

    #[test]
    fn off_and_shadow_never_lift_or_read_a_host() {
        let c = ctx(RiskClass::WriteReversible, HOST);
        for mode in [GateMode::Off, GateMode::Shadow] {
            assert_eq!(taint_lift_host(mode, &c, &taint_ask()), None);
            assert_kept(mode, &c, ALLOWLISTED);
        }
    }

    #[test]
    fn another_risk_or_no_host_keeps_the_ask() {
        for risk in [
            RiskClass::Read,
            RiskClass::WriteIrreversible,
            RiskClass::Spend,
        ] {
            assert_kept(GateMode::Enforce, &ctx(risk, HOST), ALLOWLISTED);
        }
        let no_host = ctx(RiskClass::WriteReversible, None);
        assert_kept(GateMode::Enforce, &no_host, ALLOWLISTED);
    }

    #[test]
    fn only_a_taint_stage_ask_lifts() {
        let write = ctx(RiskClass::WriteReversible, HOST);
        for d in [
            Decision::ask(STAGE_HARD, "grant_requires_approval"),
            Decision::block(STAGE_TAINT, "x"),
            Decision::allow(STAGE_GRANT, "grant_allow"),
        ] {
            let kept = lift_approved_host(GateMode::Enforce, &write, &ALLOWLISTED, d.clone());
            assert_eq!(kept, d);
        }
    }
}
