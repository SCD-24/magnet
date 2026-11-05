//! `GrantRunDestinations`: the run grants a user writes from the pre-flight, before any ask. The
//! rules are those of `approval_scope.rs`: one agent and one run, both taken from the Guard's own
//! lookup of the task, exact hosts, enforce mode only. It names no risk class because the gate never
//! lets a high-risk action use a grant (`eval::gate::grant_counts`), so step-up is never bypassed.

use std::collections::BTreeSet;

use guard_proto::guard::v1::{
    GetAgentPrincipalRequest, GrantRunDestinationsRequest, GrantRunDestinationsResponse,
};
use serde_json::json;
use tonic::Status;

use super::approval::{authenticate, Actor};
use super::approval_scope::EVENT_RUN_GRANTED;
use super::check_egress::{exact_host, principal_status};
use super::convert::{is_ulid, new_ulid, store_err};
use super::Deps;
use crate::config::{GateMode, RUN_GRANT_TTL_SECS};
use crate::store::{self, NewRunGrant, Store};

/// The most a bundle holds; keeps a request and its transaction small.
const MAX_HOSTS: usize = 200;

/// The one agent and one run a request reaches.
struct RunScope {
    agent_id: String,
    run_id: String,
}

fn failed(reason: &'static str) -> Status {
    Status::failed_precondition(reason)
}

async fn checked_hosts(d: &Deps, hosts: &[String]) -> Result<Vec<String>, Status> {
    if hosts.is_empty() || hosts.len() > MAX_HOSTS {
        return Err(Status::invalid_argument("hosts_invalid"));
    }
    let mut out = BTreeSet::new();
    for host in hosts {
        out.insert(exact_host(d, host).await?);
    }
    Ok(out.into_iter().collect())
}

/// The task's agent and live run, by the Guard's own lookup. Another user's task reads as unknown.
async fn run_scope(d: &Deps, actor: &Actor, task_id: &str) -> Result<RunScope, Status> {
    let found = d.store.task_principal(task_id).await;
    let task = found.map_err(|e| store_err(&e))?;
    let not_found = || Status::not_found("task_not_found");
    let task = task
        .filter(|t| t.user_id == actor.user_id)
        .ok_or_else(not_found)?;
    let agent_id = task.owner_agent_id.ok_or_else(not_found)?;
    let lookup = GetAgentPrincipalRequest {
        user_id: actor.user_id.clone(),
        agent_id: agent_id.clone(),
    };
    let owned = d.principals.get_agent_principal(lookup).await;
    owned.map_err(|e| principal_status(&e))?;
    let run = d.store.task_run(task_id).await.map_err(|e| store_err(&e))?;
    let run_id = run.ok_or_else(|| failed("run_scope_needs_run"))?;
    let live = d.store.run_is_live(&actor.user_id, &run_id).await;
    if !live.map_err(|e| store_err(&e))? {
        return Err(failed("run_ended"));
    }
    Ok(RunScope { agent_id, run_id })
}

/// Stores one grant and its audit event in `tx`.
async fn write_grant(
    tx: &mut store::Tx,
    ids: (&str, &str),
    scope: &RunScope,
    host: &str,
) -> Result<(), sqlx::Error> {
    let (user_id, task_id) = ids;
    let grant = NewRunGrant {
        user_id: user_id.to_string(),
        agent_id: scope.agent_id.clone(),
        run_id: scope.run_id.clone(),
        host: Some(host.to_string()),
        tool_class: None,
        ttl_secs: RUN_GRANT_TTL_SECS,
    };
    Store::insert_run_grant_in(tx, &grant).await?;
    let payload = json!({
        "source": "preflight", "host": host, "run_id": scope.run_id,
        "ttl_secs": RUN_GRANT_TTL_SECS, "changed_by": user_id,
    });
    let event = (&*new_ulid(), user_id, &*scope.agent_id, task_id);
    store::insert_event(tx, event, EVENT_RUN_GRANTED, &payload).await
}

/// Writes every grant and its audit event, all or nothing.
async fn write_grants(
    d: &Deps,
    user_id: &str,
    task_id: &str,
    scope: &RunScope,
    hosts: &[String],
) -> Result<(), sqlx::Error> {
    let mut tx = d.store.begin(user_id).await?;
    for host in hosts {
        write_grant(&mut tx, (user_id, task_id), scope, host).await?;
    }
    tx.commit().await
}

/// Grants `req.hosts` to the agent and run of `req.task_id`. Outside enforce the gate has no effect
/// and a grant would change what the egress proxy answers, so it is refused.
pub async fn grant_run_destinations(
    d: &Deps,
    req: GrantRunDestinationsRequest,
) -> Result<GrantRunDestinationsResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    if d.gate_mode != GateMode::Enforce {
        return Err(failed("run_scope_not_enforcing"));
    }
    if !is_ulid(&req.task_id) {
        return Err(Status::invalid_argument("task_id_must_be_ulid"));
    }
    let hosts = checked_hosts(d, &req.hosts).await?;
    let scope = run_scope(d, &actor, &req.task_id).await?;
    let written = write_grants(d, &actor.user_id, &req.task_id, &scope, &hosts).await;
    written.map_err(|e| store_err(&e))?;
    Ok(GrantRunDestinationsResponse {
        agent_id: scope.agent_id,
        run_id: scope.run_id,
        hosts,
    })
}
