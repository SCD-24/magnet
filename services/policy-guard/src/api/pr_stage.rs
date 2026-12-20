use tonic::Status;

use super::convert::{new_ulid, store_err};
use super::decide::Evaluated;
use super::gate_switches::load_gate_switches;
use super::propose::Call;
use crate::eval::pr::{self, BranchGate, DevCall, DevInfo, PrCtx, PrRole, PrStage};
use crate::eval::{Decision, EvalCtx, Outcome, STAGE_HARD};
use crate::store::PrBlockNotice;

const HEAD_VERIFIED: bool = true;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PrMark {
    pub role: PrRole,
    pub ask_once: bool,
    pub gate_commit: Option<String>,
    pub repo_key: Option<String>,
    pub branch: Option<String>,
    pub dev: DevInfo,
    pub facts: BranchGate,
    pub auto_allowed: bool,
}

impl Call<'_> {
    pub(super) async fn pr_staged(
        &self,
        ctx: &EvalCtx<'_>,
        dev: &DevInfo,
    ) -> Result<(Decision, PrMark, Option<String>), Status> {
        let call = pr::dev_call(dev, ctx.arguments);
        let facts = self.pr_branch_gate(&call, dev, ctx.agent_id).await?;
        let mut mark = PrMark {
            role: call.role,
            ask_once: false,
            gate_commit: facts.gate_commit.clone(),
            repo_key: call.repo_key.clone(),
            branch: call.branch.clone(),
            dev: dev.clone(),
            facts: facts.clone(),
            auto_allowed: false,
        };
        let pushed = self.pr_gate_pushed(&call, dev, &facts).await?;
        if let Some(block) = pr::gate_rule(&call, &facts, pushed) {
            return Ok((block, mark, None));
        }
        let Some(stage) = self.pr_approval_stage(ctx, call.role, &facts).await? else {
            mark.auto_allowed = !ctx.approved;
            let (decision, reason) = self.pipeline_decision(ctx).await?;
            return Ok((decision, mark, reason));
        };
        if stage.decision.outcome == Outcome::Block {
            return Ok((stage.decision, mark, None));
        }
        let (pipeline, reason) = self.pipeline_decision(ctx).await?;
        let decision = pr::stricter(stage.decision, pipeline);
        mark.ask_once = stage.ask_once && decision.outcome == Outcome::Ask;
        Ok((decision, mark, reason))
    }

    async fn pr_branch_gate(
        &self,
        call: &DevCall,
        dev: &DevInfo,
        agent_id: &str,
    ) -> Result<BranchGate, Status> {
        if call.role != PrRole::OpenPr {
            return Ok(BranchGate::default());
        }
        let (store, user) = (&self.d.store, &self.tp.user_id);
        let read = match (call.repo_key.as_deref(), call.branch.as_deref()) {
            (Some(key), Some(branch)) => {
                let fold = dev.fold_repo_case;
                store
                    .dev_branch_gate(user, agent_id, key, branch, fold)
                    .await
            }
            _ => store.dev_any_gate(user).await.map(|required| BranchGate {
                required,
                ..BranchGate::default()
            }),
        };
        read.map_err(|e| store_err(&e))
    }

    async fn pr_gate_pushed(
        &self,
        call: &DevCall,
        dev: &DevInfo,
        facts: &BranchGate,
    ) -> Result<bool, Status> {
        let parts = (call.repo_key.as_deref(), call.branch.as_deref());
        let (Some(key), Some(branch)) = parts else {
            return Ok(false);
        };
        let Some(commit) = facts.gate_commit.as_deref() else {
            return Ok(false);
        };
        if !facts.required || !facts.passed() {
            return Ok(false);
        }
        let key = (key, dev.fold_repo_case);
        let read = self.d.store.pushed(&self.tp.user_id, key, branch, commit);
        read.await.map_err(|e| store_err(&e))
    }

    async fn pr_approval_stage(
        &self,
        ctx: &EvalCtx<'_>,
        role: PrRole,
        facts: &BranchGate,
    ) -> Result<Option<PrStage>, Status> {
        let setting = self.d.store.pr_approval(&self.tp.user_id).await;
        let setting = setting.map_err(|e| store_err(&e))?;
        let choice = match role {
            PrRole::OpenPr => setting.open_pr,
            PrRole::MergePr => setting.merge_pr,
        };
        let approved = ctx.approved && self.pr_approval_holds(role, facts).await?;
        let switches = load_gate_switches(self.d, &self.tp.user_id, ctx.agent_id).await;
        let pr_ctx = PrCtx {
            approved,
            skip_all: switches.skips_all(),
            unattended: ctx.unattended,
            gate_passed: facts.passed(),
            gate_acked: facts.gate_acked,
            head_verified: HEAD_VERIFIED,
        };
        let stage = pr::approval_stage(role, choice, pr_ctx);
        let blocked = stage.as_ref().map(|s| s.decision.outcome) == Some(Outcome::Block);
        if ctx.approved && !approved && !blocked {
            return Ok(Some(PrStage {
                decision: Decision::block(pr::STAGE_PR, pr::REASON_PR_APPROVAL_STALE),
                ask_once: false,
            }));
        }
        Ok(stage)
    }

    async fn pr_approval_holds(&self, role: PrRole, facts: &BranchGate) -> Result<bool, Status> {
        let found = self
            .d
            .store
            .approval_pr(&self.tp.user_id, &self.req.request_id);
        let Some(ap) = found.await.map_err(|e| store_err(&e))? else {
            return Ok(false);
        };
        let commit_holds = role == PrRole::MergePr || ap.gate_commit == facts.gate_commit;
        Ok(ap.stage.as_deref() == Some(role.as_str()) && commit_holds)
    }

    pub(super) async fn note_pr_block(&self, ev: &Evaluated) {
        let (Some(mark), d) = (&ev.pr, &ev.decision) else {
            return;
        };
        let unattended = self.req.unattended || self.tp.unattended();
        let merge_hard = mark.role == PrRole::MergePr && d.stage == STAGE_HARD;
        let noted = d.reason == pr::REASON_PR_NEEDS_USER || merge_hard;
        if d.outcome != Outcome::Block || !unattended || !noted {
            return;
        }
        let id = new_ulid();
        let notice = PrBlockNotice {
            id: &id,
            user_id: &self.tp.user_id,
            agent_id: &self.req.agent_id,
            role: mark.role.as_str(),
            reason: &d.reason,
            repo_key: mark.repo_key.as_deref(),
            branch: mark.branch.as_deref(),
        };
        if let Err(e) = self.d.store.insert_pr_block_notice(&notice).await {
            tracing::warn!(error = %e, agent_id = %self.req.agent_id, "pr block notice not stored");
        }
    }
}
