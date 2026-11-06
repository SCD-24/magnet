//! Loading the user's gate switches and applying them to a tool call. Only enforce mode reads them,
//! so off and shadow make no new query. A failed read counts as off: the action asks as it does
//! today, and nothing is lifted on an unknown.

use tonic::Status;

use super::gate_facts::{gate_verdict, load_facts};
use super::propose::Call;
use super::Deps;
use crate::config::GateMode;
use crate::eval::switches::{lift_judge_ask, lift_rule_ask, mark_lifted, GateSwitches};
use crate::eval::{self, Decision, EvalCtx, Stage};

/// The switches of `agent_id`, or the read's failure. Off and shadow answer off without a query.
pub async fn try_load_gate_switches(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
) -> Result<GateSwitches, sqlx::Error> {
    if d.gate_mode != GateMode::Enforce {
        return Ok(GateSwitches::default());
    }
    let (skip_all, agent_skip_all, agent_override) =
        d.store.gate_switches(user_id, agent_id).await?;
    Ok(GateSwitches {
        skip_all,
        agent_skip_all,
        agent_override,
    })
}

/// [`try_load_gate_switches`], with a failed read as off.
pub async fn load_gate_switches(d: &Deps, user_id: &str, agent_id: &str) -> GateSwitches {
    let read = try_load_gate_switches(d, user_id, agent_id).await;
    read.unwrap_or_else(|e| {
        tracing::warn!(error = %e, agent_id, "gate switch read failed; treating them as off");
        GateSwitches::default()
    })
}

impl Call<'_> {
    /// The tool call's decision from the stages on: the rule stages, the gate, the judge and taint.
    /// An approved action has nothing left to lift, so it reads nothing. A taint ASK an approved
    /// host does not lift is lifted last by the agent's skip-all.
    pub(super) async fn staged_decision(&self, ctx: &EvalCtx<'_>) -> Result<Decision, Status> {
        let switches = if ctx.approved {
            GateSwitches::default()
        } else {
            load_gate_switches(self.d, &self.tp.user_id, ctx.agent_id).await
        };
        let (gate, vm_gate) = (self.d.gate_mode, self.d.effective_vm_gate());
        let staged = eval::run_stages(gate, vm_gate, ctx);
        let (stage, rule_lifted) = lift_rule_ask(gate, vm_gate, ctx, staged, switches);
        let (stage, gate_lifted) = self.gate_or_lift(ctx, stage, switches).await?;
        let (decision, judge_lifted) = match stage {
            Stage::Done(d) => (d, false),
            Stage::NeedsJudge(base) => {
                let (judge, lifted) = lift_judge_ask(self.judge().await, switches);
                (eval::finish(gate, vm_gate, ctx, base, judge), lifted)
            }
        };
        let lifted = rule_lifted || gate_lifted || judge_lifted;
        let marked = mark_lifted(decision, lifted, switches);
        let decision = self.lift_for_approved_host(ctx, marked).await?;
        Ok(eval::lift_agent_skip_all(gate, switches, decision))
    }

    /// Lifts a tainted write's ASK when its host is on the allowlist or granted for the run. It
    /// reads those facts itself, because a switch or a rule ALLOW may have skipped the gate.
    async fn lift_for_approved_host(
        &self,
        ctx: &EvalCtx<'_>,
        decision: Decision,
    ) -> Result<Decision, Status> {
        let mode = self.d.gate_mode;
        let Some(host) = eval::taint_lift_host(mode, ctx, &decision) else {
            return Ok(decision);
        };
        let facts = load_facts(self.d, &self.gate_input(), ctx, &host).await?;
        Ok(eval::lift_approved_host(mode, ctx, &facts, decision))
    }

    /// Applies the gate, or under a switch only asks whether it would have stopped the action, which
    /// is what the audit reason records. A lifted gate appends no refusal event.
    async fn gate_or_lift(
        &self,
        ctx: &EvalCtx<'_>,
        stage: Stage,
        switches: GateSwitches,
    ) -> Result<(Stage, bool), Status> {
        if !switches.lifts_gate() {
            return Ok((self.gated(ctx, stage).await?, false));
        }
        let stopped = gate_verdict(self.d, &self.gate_input(), ctx, &stage).await?;
        Ok((stage, stopped.is_some()))
    }
}
