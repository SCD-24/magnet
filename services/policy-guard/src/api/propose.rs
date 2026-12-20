use guard_proto::guard::v1::{ActionKind, ActionOutcome, ActionRequest};
use serde_json::Value;
use tonic::Status;

use super::convert::{is_ulid, store_err, unrecorded_block};
use super::decide::Prefetched;
use super::Deps;
use crate::eval::{
    action_hash, canonical_arguments, is_runtime_executed, job_over_cap, plan_check,
    reviewer_check, skills_propose_check, workspace_check, Confined, Decision, HashInput, Outcome,
    PlanCaller, REASON_RUN_JOB_OVER_SETTING, RUN_JOB_TOOL_REF, STAGE_HARD,
};
use crate::store::{DecisionRow, SubAgentRow, TaskPrincipal};

pub(super) struct Call<'a> {
    pub d: &'a Deps,
    pub tp: &'a TaskPrincipal,
    pub req: &'a ActionRequest,
    pub pre: Option<&'a Prefetched>,
    pub args: Value,
    pub hash: [u8; 32],
    pub taint: Vec<String>,
    pub sub: Option<SubAgentRow>,
}

pub(super) fn validate_ids(req: &ActionRequest) -> Result<(), Status> {
    if [&req.request_id, &req.task_id, &req.agent_id]
        .iter()
        .all(|s| is_ulid(s))
    {
        Ok(())
    } else {
        Err(Status::invalid_argument("ids_must_be_ulids"))
    }
}

fn task_checks(tp: &TaskPrincipal, req: &ActionRequest) -> Option<Decision> {
    if tp.owner_agent_id.as_deref() != Some(req.agent_id.as_str()) {
        return Some(Decision::block("task", "task_owner_mismatch"));
    }
    let pinned = tp.definition_version.map(|v| v.to_string());
    match pinned {
        None => Some(Decision::block(
            "definition_version",
            "definition_version_unset",
        )),
        Some(v) if v != req.definition_version => Some(Decision::block(
            "definition_version",
            "definition_version_mismatch",
        )),
        Some(_) => skills_propose_check(tp, &req.tool_ref, req.unattended || tp.unattended()),
    }
}

fn plan_gate(call: &Call<'_>) -> Option<Decision> {
    if call.req.kind != ActionKind::ToolCall as i32 {
        return None;
    }
    let sub = call.sub.as_ref();
    let caller = PlanCaller {
        is_sub: sub.is_some(),
        plan_id: sub.and_then(|s| s.plan_id.as_deref()),
        plan_task_id: sub.and_then(|s| s.plan_task_id.as_deref()),
        review_id: sub.and_then(|s| s.review_id.as_deref()),
    };
    plan_check(&caller, &call.req.tool_ref, &call.args)
}

fn reviewer_gate(call: &Call<'_>) -> Option<Decision> {
    call.sub.as_ref()?.review_id.as_ref()?;
    let is_spawn = call.req.kind == ActionKind::SpawnSubagent as i32;
    if !is_spawn && call.req.kind != ActionKind::ToolCall as i32 {
        return None;
    }
    reviewer_check(is_spawn, &call.req.tool_ref, &call.args)
}

fn workspace_gate(call: &Call<'_>) -> Option<Decision> {
    let sub = call.sub.as_ref().filter(|s| s.isolation == "workspace")?;
    let is_spawn = call.req.kind == ActionKind::SpawnSubagent as i32;
    if !is_spawn && call.req.kind != ActionKind::ToolCall as i32 {
        return None;
    }
    let confined = Confined {
        folder: sub.workspace_path.as_deref(),
    };
    workspace_check(Some(confined), is_spawn, &call.req.tool_ref, &call.args)
}

async fn job_gate(call: &Call<'_>) -> Result<Option<Decision>, Status> {
    if call.req.kind != ActionKind::ToolCall as i32 || call.req.tool_ref != RUN_JOB_TOOL_REF {
        return Ok(None);
    }
    let store = &call.d.store;
    let cap = store.dev_job_minutes_max(&call.tp.user_id, &call.req.agent_id);
    let cap = cap.await.map_err(|e| store_err(&e))?;
    let over = job_over_cap(&call.args, cap);
    Ok(over.then(|| Decision::block(STAGE_HARD, REASON_RUN_JOB_OVER_SETTING)))
}

fn effective_taint(tp: &TaskPrincipal, req: &ActionRequest) -> Vec<String> {
    let mut taint: Vec<String> = Vec::new();
    for label in &tp.inherited_taint {
        if !taint.contains(label) {
            taint.push(label.clone());
        }
    }
    let mut omitted: Vec<String> = taint.clone();
    omitted.retain(|l| !req.taint.contains(l));
    for label in &req.taint {
        if !taint.contains(label) {
            taint.push(label.clone());
        }
    }
    if !omitted.is_empty() {
        tracing::warn!(task_id = %req.task_id, labels = ?omitted, "taint_floor_applied");
    }
    taint
}

fn hash_request(tp: &TaskPrincipal, req: &ActionRequest) -> Result<(Value, [u8; 32]), Status> {
    let kind = ActionKind::try_from(req.kind)
        .map_err(|_| Status::invalid_argument("unknown_kind"))?
        .as_str_name();
    let kind = kind.strip_prefix("ACTION_KIND_").unwrap_or(kind);
    let input = HashInput {
        user_id: &tp.user_id,
        agent_id: &req.agent_id,
        task_id: &req.task_id,
        kind,
        tool_ref: &req.tool_ref,
        destination: &req.destination,
        credential_handle: &req.credential_handle,
    };
    let args = canonical_arguments(&req.arguments)
        .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))?;
    let hash = action_hash(&input, &req.arguments)
        .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))?;
    Ok((args, hash))
}

pub async fn handle(d: &Deps, caller: &str, req: ActionRequest) -> Result<ActionOutcome, Status> {
    if caller != req.agent_id {
        return Err(Status::permission_denied("agent_mismatch"));
    }
    validate_ids(&req)?;
    let found = d.store.task_principal(&req.task_id).await;
    let Some(tp) = found.map_err(|e| store_err(&e))? else {
        return Ok(unrecorded_block("task", "task_unknown"));
    };
    process(d, &tp, &req, None).await
}

pub(super) async fn process(
    d: &Deps,
    tp: &TaskPrincipal,
    req: &ActionRequest,
    pre: Option<&Prefetched>,
) -> Result<ActionOutcome, Status> {
    let (args, hash) = hash_request(tp, req)?;
    let sub = d.store.task_sub_agent(&tp.user_id, &req.task_id).await;
    let sub = sub.map_err(|e| store_err(&e))?;
    let call = Call {
        sub,
        d,
        tp,
        req,
        pre,
        args,
        hash,
        taint: effective_taint(tp, req),
    };
    if let Some(blocked) = task_checks(tp, req) {
        return call.record_block(&blocked).await;
    }
    if let Some(blocked) = call.account_gate().await? {
        return call.record_block(&blocked).await;
    }
    let gated = plan_gate(&call)
        .or_else(|| reviewer_gate(&call))
        .or_else(|| workspace_gate(&call));
    let gated = match gated {
        Some(blocked) => Some(blocked),
        None => job_gate(&call).await?,
    };
    let gated = match gated {
        Some(blocked) => Some(blocked),
        None => call.wake_gate().await?,
    };
    let gated = match gated {
        Some(blocked) => Some(blocked),
        None => call.routine_grant_gate().await?,
    };
    if let Some(blocked) = gated {
        return call.record_block(&blocked).await;
    }
    let prior = d.store.latest_decision(&tp.user_id, &req.request_id).await;
    match prior.map_err(|e| store_err(&e))? {
        Some(row) => call.replay_or_supersede(row).await,
        None => call.fresh().await,
    }
}

impl Call<'_> {
    async fn replay_or_supersede(&self, prior: DecisionRow) -> Result<ActionOutcome, Status> {
        let expired = prior.outcome == "allow"
            && prior.action_hash == self.hash
            && self.req.kind == ActionKind::ToolCall as i32
            && is_runtime_executed(&self.req.tool_ref)
            && prior.age_secs > self.d.computer_decision_ttl_secs;
        if !expired {
            return self.resume(prior).await;
        }
        let ttl = self.d.computer_decision_ttl_secs;
        let done = self
            .d
            .store
            .supersede_expired_allow(&self.tp.user_id, &prior.id, ttl)
            .await;
        if !done.map_err(|e| store_err(&e))? {
            return self.resume_live().await;
        }
        self.fresh_carrying_approval().await
    }

    async fn resume_live(&self) -> Result<ActionOutcome, Status> {
        let found = self
            .d
            .store
            .latest_decision(&self.tp.user_id, &self.req.request_id)
            .await;
        match found.map_err(|e| store_err(&e))? {
            Some(row) => self.resume(row).await,
            None => self.fresh().await,
        }
    }

    async fn fresh_carrying_approval(&self) -> Result<ActionOutcome, Status> {
        let found = self
            .d
            .store
            .approval_for_request(&self.tp.user_id, &self.req.request_id)
            .await;
        let approval = found.map_err(|e| store_err(&e))?;
        let carried = approval
            .as_ref()
            .is_some_and(|a| a.status == "consumed" && a.action_hash == self.hash);
        if !carried {
            return self.fresh().await;
        }
        let ev = self.decide(true).await?;
        match ev.decision.outcome {
            Outcome::Allow | Outcome::Block => self.record(&ev, None).await,
            Outcome::Ask => {
                let d = Decision::block("approval", "approval_already_consumed");
                self.record_block(&d).await
            }
        }
    }

    async fn fresh(&self) -> Result<ActionOutcome, Status> {
        let ev = self.decide(false).await?;
        let out = self.record(&ev, None).await?;
        self.note_pr_block(&ev).await;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ULID: &str = "01HZX0000000000000000000AA";

    fn request(origin_json: Option<&str>) -> ActionRequest {
        ActionRequest {
            request_id: ULID.into(),
            task_id: ULID.into(),
            agent_id: ULID.into(),
            kind: ActionKind::ToolCall as i32,
            tool_ref: "t@1:run".into(),
            arguments: br#"{"a":1}"#.to_vec(),
            origin_json: origin_json.map(str::to_string),
            sub_agent_id: None,
            ..Default::default()
        }
    }

    fn principal() -> TaskPrincipal {
        TaskPrincipal {
            user_id: ULID.into(),
            owner_agent_id: Some(ULID.into()),
            mode: "normal".into(),
            definition_version: Some(1),
            goal: None,
            hop: 0,
            delegation_depth: 0,
            requested_by: None,
            routine_id: None,
            inherited_taint: Vec::new(),
            goal_author: None,
            unattended: false,
        }
    }

    #[test]
    fn origin_never_reaches_the_action_hash() {
        let tp = principal();
        let (_, bare) = hash_request(&tp, &request(None)).unwrap();
        for origin in [
            Some("[]"),
            Some(r#"[{"host":"a","firstSeen":"t","via":"v"}]"#),
            Some("junk"),
        ] {
            let (_, with) = hash_request(&tp, &request(origin)).unwrap();
            assert_eq!(with, bare, "{origin:?}");
        }
    }

    #[test]
    fn effective_taint_is_the_deduplicated_union_inherited_first() {
        let mut tp = principal();
        let mut req = request(None);
        assert_eq!(effective_taint(&tp, &req), Vec::<String>::new());
        tp.inherited_taint = vec!["web".into(), "mail".into()];
        assert_eq!(effective_taint(&tp, &req), ["web", "mail"]);
        req.taint = vec!["mail".into(), "file".into(), "mail".into()];
        assert_eq!(effective_taint(&tp, &req), ["web", "mail", "file"]);
        req.taint = (0..40).map(|i| format!("l{i}")).collect();
        let all = effective_taint(&tp, &req);
        assert_eq!(all[..2], ["web", "mail"]);
        assert_eq!(all.len(), 42);
    }
}
