//! `ProposeAction`: identity, task and idempotency checks, then evaluation.

use guard_proto::guard::v1::{ActionKind, ActionOutcome, ActionRequest};
use serde_json::Value;
use tonic::Status;

use super::convert::{is_ulid, store_err, unrecorded_block};
use super::decide::Prefetched;
use super::Deps;
use crate::eval::{action_hash, canonical_arguments, Decision, HashInput};
use crate::store::TaskPrincipal;

/// A validated proposal bound to its task lookup and recomputed hash.
pub(super) struct Call<'a> {
    pub d: &'a Deps,
    pub tp: &'a TaskPrincipal,
    pub req: &'a ActionRequest,
    pub pre: Option<&'a Prefetched>,
    pub args: Value,
    pub hash: [u8; 32],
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
        Some(_) => None,
    }
}

fn hash_request(tp: &TaskPrincipal, req: &ActionRequest) -> Result<(Value, [u8; 32]), Status> {
    let kind = ActionKind::try_from(req.kind)
        .map_err(|_| Status::invalid_argument("unknown_kind"))?
        .as_str_name();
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

/// Handles a proposal from the agent identified by `caller` (taken from its SVID).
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

/// Runs one validated proposal against its resolved task, with optional batch-wide lookups.
pub(super) async fn process(
    d: &Deps,
    tp: &TaskPrincipal,
    req: &ActionRequest,
    pre: Option<&Prefetched>,
) -> Result<ActionOutcome, Status> {
    let (args, hash) = hash_request(tp, req)?;
    let call = Call {
        d,
        tp,
        req,
        pre,
        args,
        hash,
    };
    // The task is resolved (uid known), so these blocks are persisted like any decision.
    if let Some(blocked) = task_checks(tp, req) {
        return call.record_block(&blocked).await;
    }
    let prior = d.store.latest_decision(&tp.user_id, &req.request_id).await;
    match prior.map_err(|e| store_err(&e))? {
        Some(row) => call.resume(row).await,
        None => call.fresh().await,
    }
}

impl Call<'_> {
    async fn fresh(&self) -> Result<ActionOutcome, Status> {
        let ev = self.decide(false).await?;
        self.record(&ev, None).await
    }
}
