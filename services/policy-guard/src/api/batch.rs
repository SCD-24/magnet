//! `ProposeActions`: shared lookups once, then each action through the per-action pipeline.

use std::collections::{HashMap, HashSet};

use futures_util::future::join_all;
use guard_proto::guard::v1::action_result::Result as ItemResult;
use guard_proto::guard::v1::tool_risk_result::Result as RiskResult;
use guard_proto::guard::v1::{
    ActionBatch, ActionBatchOutcome, ActionError, ActionKind, ActionRequest, ActionResult,
    GetAgentPrincipalRequest, GetToolRisksRequest, ListGrantsRequest, LookupError,
};
use tonic::Status;

use super::convert::{client_err, store_err, unrecorded_block};
use super::decide::Prefetched;
use super::propose::{process, validate_ids};
use super::Deps;
use crate::clients::ClientError;
use crate::store::TaskPrincipal;

/// Most actions accepted in one batch.
pub const MAX_BATCH_ACTIONS: usize = 32;

fn check_shape(caller: &str, actions: &[ActionRequest]) -> Result<(), Status> {
    if actions.is_empty() || actions.len() > MAX_BATCH_ACTIONS {
        return Err(Status::invalid_argument("batch_size"));
    }
    if actions.iter().any(|a| a.agent_id != caller) {
        return Err(Status::permission_denied("agent_mismatch"));
    }
    if actions.iter().any(|a| a.task_id != actions[0].task_id) {
        return Err(Status::invalid_argument("batch_mixed_task"));
    }
    let mut seen = HashSet::new();
    if !actions.iter().all(|a| seen.insert(a.request_id.as_str())) {
        return Err(Status::invalid_argument("batch_duplicate_request_id"));
    }
    Ok(())
}

fn unavailable(e: &ClientError) -> Option<Status> {
    e.is_unavailable().then(|| client_err(e))
}

fn risk_map(
    wanted: &[String],
    results: Vec<guard_proto::guard::v1::ToolRiskResult>,
) -> HashMap<String, Result<guard_proto::guard::v1::ToolRiskInfo, LookupError>> {
    let mut map: HashMap<_, _> = results
        .into_iter()
        .filter_map(|r| {
            let found = match r.result? {
                RiskResult::Info(i) => Ok(i),
                RiskResult::Error(e) => Err(e),
            };
            Some((r.tool_ref, found))
        })
        .collect();
    for name in wanted {
        map.entry(name.clone()).or_insert_with(|| {
            Err(LookupError {
                code: tonic::Code::NotFound as i32,
                message: "missing".into(),
            })
        });
    }
    map
}

async fn prefetch(
    d: &Deps,
    tp: &TaskPrincipal,
    agent_id: &str,
    actions: &[ActionRequest],
) -> Result<Prefetched, Status> {
    let user_id = tp.user_id.clone();
    let mut refs: Vec<String> = Vec::new();
    for a in actions
        .iter()
        .filter(|a| a.kind == ActionKind::ToolCall as i32)
    {
        if !refs.contains(&a.tool_ref) {
            refs.push(a.tool_ref.clone());
        }
    }
    let principal = d.principals.get_agent_principal(GetAgentPrincipalRequest {
        user_id: user_id.clone(),
        agent_id: agent_id.to_string(),
    });
    let grants = d.principals.list_grants(ListGrantsRequest {
        user_id: user_id.clone(),
        agent_id: agent_id.to_string(),
    });
    let risks = async {
        if refs.is_empty() {
            return Ok(Vec::new());
        }
        let req = GetToolRisksRequest {
            user_id,
            tool_refs: refs.clone(),
        };
        d.tool_risk.get_tool_risks(req).await.map(|r| r.results)
    };
    let account = d.users.account_status(&tp.user_id);
    let (principal, grants, risks, account_status) =
        tokio::join!(principal, grants, risks, account);
    let grants = grants.map(|g| g.grants);
    let failed = [
        principal.as_ref().err(),
        grants.as_ref().err(),
        risks.as_ref().err(),
        account_status.as_ref().err(),
    ];
    if let Some(status) = failed.into_iter().flatten().find_map(unavailable) {
        return Err(status);
    }
    let results = risks.unwrap_or_default();
    Ok(Prefetched {
        principal,
        grants,
        risks: risk_map(&refs, results),
        account_status,
    })
}

async fn one(d: &Deps, tp: &TaskPrincipal, pre: &Prefetched, req: &ActionRequest) -> ActionResult {
    let res = match validate_ids(req) {
        Ok(()) => process(d, tp, req, Some(pre)).await,
        Err(s) => Err(s),
    };
    let result = match res {
        Ok(o) => ItemResult::Outcome(o),
        Err(s) => ItemResult::Error(ActionError {
            code: s.code() as i32,
            message: s.message().to_string(),
        }),
    };
    ActionResult {
        request_id: req.request_id.clone(),
        result: Some(result),
    }
}

fn all_unknown(actions: &[ActionRequest]) -> ActionBatchOutcome {
    let results = actions
        .iter()
        .map(|a| ActionResult {
            request_id: a.request_id.clone(),
            result: Some(ItemResult::Outcome(unrecorded_block(
                "task",
                "task_unknown",
            ))),
        })
        .collect();
    ActionBatchOutcome { results }
}

/// Handles a batch from the agent identified by `caller` (taken from its SVID).
pub async fn handle(
    d: &Deps,
    caller: &str,
    batch: ActionBatch,
) -> Result<ActionBatchOutcome, Status> {
    let actions = batch.actions;
    check_shape(caller, &actions)?;
    let found = d.store.task_principal(&actions[0].task_id).await;
    let Some(tp) = found.map_err(|e| store_err(&e))? else {
        return Ok(all_unknown(&actions));
    };
    let pre = prefetch(d, &tp, caller, &actions).await?;
    // `tp` is read once and the items run concurrently, so the taint floor an Enforce-mode ALLOW of
    // one item writes (`policy.taint_task`) is not seen by the other items of the same batch: they
    // are evaluated against the task's taint as it stood when the batch arrived, plus each item's
    // own request taint. The written floor applies from the task's next proposal or batch on.
    let results = join_all(actions.iter().map(|a| one(d, &tp, &pre, a))).await;
    Ok(ActionBatchOutcome { results })
}
