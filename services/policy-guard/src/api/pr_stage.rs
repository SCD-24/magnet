//! The pull-request stage of a tool call with a role in shipping code. The stage and the existing
//! pipeline (hard rules first, skip-all included) are each worked out on their own and the stricter
//! answer wins: the stage is never put in front of the hard rules, and its ASK is never passed
//! through a skip-all. A BLOCK of the stage is returned at once. Every read is required: a failed
//! or empty one fails the call closed.

use tonic::Status;

use super::convert::{new_ulid, store_err};
use super::decide::Evaluated;
use super::gate_switches::load_gate_switches;
use super::propose::Call;
use crate::eval::pr::{self, BranchGate, DevCall, DevInfo, PrCtx, PrRole, PrStage};
use crate::eval::{Decision, EvalCtx, Outcome, STAGE_HARD};
use crate::store::PrBlockNotice;

/// Whether the Guard's own head probe showed the branch is the gate's commit. The probe runs at
/// dispatch, before the call leaves (`pr_probe`): an `auto` ALLOW whose head is not the gate's
/// commit, or whose probe fails, is turned into the stage's ASK there, so the stored gate is
/// never trusted without the head.
const HEAD_VERIFIED: bool = true;

/// The pull-request marks of a call: stored on its approval and on its block notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PrMark {
    /// The tool's role.
    pub role: PrRole,
    /// Whether the stage's ASK asks once.
    pub ask_once: bool,
    /// The gate commit of the branch's plan, when there is one.
    pub gate_commit: Option<String>,
    /// The repository's key, when readable.
    pub repo_key: Option<String>,
    /// The head branch, when readable.
    pub branch: Option<String>,
    /// The tool's registry facts.
    pub dev: DevInfo,
    /// The branch's gate as read for the decision.
    pub facts: BranchGate,
    /// Whether the stage let the call through on the user's `auto` (no approval was given).
    pub auto_allowed: bool,
}

impl Call<'_> {
    /// The decision of a call with a role in shipping code: the gate rule, then the approval
    /// stage, then the pipeline; the stricter of the stage and the pipeline wins.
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

    /// The gate of the branch an opened pull request comes from. Without a readable repository
    /// and branch the gate counts required when any agent of the user requires it. A merge reads
    /// no gate here.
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

    /// Whether the gate's commit was seen pushed to the opened branch. Read only for a required,
    /// passed gate, the one case the gate rule asks it; `false` otherwise.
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

    /// The `pr_approval` stage with the user's setting, the switches and the approval's commit.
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

    /// Whether this request's approval was raised by the stage for `role` on the gate commit the
    /// branch has now (both without a commit counts equal). A merge's stored commit is the head
    /// the Guard probed when it asked; it is compared with a new probe at dispatch (`pr_probe`).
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

    /// Tells the user why a pull-request step of an unattended task was held back: the stage's
    /// `pr_needs_user`, or the hard rules' block of a merge. One notice row in its own
    /// transaction; a failed write is logged and never changes the decision.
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
