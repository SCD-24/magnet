//! Loading the user's gate switches and applying them to a tool call. Only enforce mode reads them,
//! so off and shadow make no new query. A failed read counts as off: the action asks as it would
//! with every switch off, and nothing is lifted on an unknown.

use tonic::Status;

use super::gate_facts::{gate_verdict, load_facts};
use super::pr_stage::PrMark;
use super::propose::Call;
use super::Deps;
use crate::config::GateMode;
use crate::eval::pr::DevInfo;
use crate::eval::switches::{self, mark_lifted, GateSwitches};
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
    /// The tool call's decision from the stages on. A call with a role in shipping code also runs
    /// the pull-request stage, and the stricter answer wins ([`Call::pr_staged`]); any other call
    /// gets the [`Call::pipeline_decision`] alone.
    pub(super) async fn staged_decision(
        &self,
        ctx: &EvalCtx<'_>,
        dev: Option<&DevInfo>,
    ) -> Result<(Decision, Option<PrMark>, Option<String>), Status> {
        if let Some(dev) = dev {
            let (decision, mark, reason) = self.pr_staged(ctx, dev).await?;
            Ok((decision, Some(mark), reason))
        } else {
            let (decision, reason) = self.pipeline_decision(ctx).await?;
            Ok((decision, None, reason))
        }
    }

    /// The tool call's decision from the stages on: the rule stages, the gate, the judge and taint.
    /// An approved action has nothing left to lift, so it reads nothing. Under a skip-all the
    /// call counts approved ([`switches::skip_all_decision`]); else only the override lifts the
    /// gate.
    /// The judge's reason for an ASK or BLOCK comes back beside the decision.
    pub(super) async fn pipeline_decision(
        &self,
        ctx: &EvalCtx<'_>,
    ) -> Result<(Decision, Option<String>), Status> {
        let switches = if ctx.approved {
            GateSwitches::default()
        } else {
            load_gate_switches(self.d, &self.tp.user_id, ctx.agent_id).await
        };
        if switches.skips_all() {
            return self.skip_all_decision(ctx, switches).await;
        }
        let (gate, vm_gate) = (self.d.gate_mode, self.d.effective_vm_gate());
        let staged = eval::run_stages(gate, vm_gate, ctx);
        let (stage, gate_lifted) = self.gate_or_lift(ctx, staged, switches).await?;
        let (decision, reason) = match stage {
            Stage::Done(d) => (d, None),
            Stage::NeedsJudge(base) => {
                let (result, reason) = self.judge().await;
                (eval::finish(gate, vm_gate, ctx, base, result), reason)
            }
        };
        let marked = mark_lifted(decision, gate_lifted, switches);
        Ok((self.lift_for_approved_host(ctx, marked).await?, reason))
    }

    /// The decision under a skip-all: the judge is asked once, only when the approved call waits
    /// for it, and the gate is read without effect, only for the audit reason.
    async fn skip_all_decision(
        &self,
        ctx: &EvalCtx<'_>,
        switches: GateSwitches,
    ) -> Result<(Decision, Option<String>), Status> {
        let modes = (self.d.gate_mode, self.d.effective_vm_gate());
        let (judge, reason) = if switches::waits_for_judge(modes, ctx) {
            let (result, reason) = self.judge().await;
            (Some(result), reason)
        } else {
            (None, None)
        };
        let staged = eval::run_stages(modes.0, modes.1, ctx);
        let stopped = gate_verdict(self.d, &self.gate_input(), ctx, &staged).await?;
        let gate_stopped = stopped.is_some();
        let decision = switches::skip_all_decision(modes, ctx, judge, gate_stopped, switches);
        Ok((decision, reason))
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

    /// Applies the gate, or under the override only asks whether it would have stopped the action,
    /// which is what the audit reason records. A lifted gate appends no refusal event.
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
