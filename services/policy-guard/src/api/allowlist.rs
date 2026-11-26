//! The allowlist RPCs, in the shape of `set_switches.rs`: Platform API only, the user from the OIDC
//! token the guard validates itself, the agent's ownership checked, exact hosts through the shared
//! normalizer, and one audit event per change. No proposal, worker or imported config reaches them.

use guard_proto::guard::v1::{
    AddDestinationAllowRequest, DestinationAllow, GetAgentPrincipalRequest,
    ListDestinationAllowRequest, ListDestinationAllowResponse, RemoveDestinationAllowRequest,
    RemoveDestinationAllowResponse,
};
use serde_json::json;
use tonic::Status;

use super::approval::authenticate;
use super::check_egress::{exact_host, principal_status};
use super::convert::{is_ulid, new_ulid, store_err};
use super::Deps;
use crate::store::{self, AllowRow, Tx};

/// Event noting that a user allowed a host.
pub(super) const EVENT_ALLOW_ADDED: &str = "policy.destination_allow_added";
/// Event noting that a user took a host back.
pub(super) const EVENT_ALLOW_REMOVED: &str = "policy.destination_allow_removed";
/// Source of an entry the user added by hand.
const SOURCE_USER: &str = "user";
const UUID_LEN: usize = 36;

/// Refuses anything but a lowercase or uppercase UUID, before it reaches a query.
pub(super) fn check_uuid(id: &str) -> Result<(), Status> {
    let dash = |i: usize| matches!(i, 8 | 13 | 18 | 23);
    let fits = |(i, c): (usize, char)| {
        if dash(i) {
            c == '-'
        } else {
            c.is_ascii_hexdigit()
        }
    };
    if id.len() == UUID_LEN && id.chars().enumerate().all(fits) {
        Ok(())
    } else {
        Err(Status::invalid_argument("id_must_be_uuid"))
    }
}

/// Serializes one user's destination changes, so a bundle and its rows are seen together.
pub(super) async fn begin_change(d: &Deps, user_id: &str) -> Result<Tx, sqlx::Error> {
    let mut tx = d.store.begin(user_id).await?;
    store::lock_request(&mut tx, &format!("destinations:{user_id}")).await?;
    Ok(tx)
}

pub(super) fn to_pb(row: AllowRow) -> DestinationAllow {
    DestinationAllow {
        id: row.id,
        agent_id: row.agent_id.unwrap_or_default(),
        host: row.host,
        source: row.source,
    }
}

/// The scope of a new entry: `None` for all agents, else an agent the user owns.
async fn checked_scope<'a>(
    d: &Deps,
    user_id: &str,
    agent_id: &'a str,
) -> Result<Option<&'a str>, Status> {
    if agent_id.is_empty() {
        return Ok(None);
    }
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    let lookup = GetAgentPrincipalRequest {
        user_id: user_id.to_string(),
        agent_id: agent_id.to_string(),
    };
    let found = d.principals.get_agent_principal(lookup).await;
    found.map_err(|e| principal_status(&e))?;
    Ok(Some(agent_id))
}

async fn store_entry(
    d: &Deps,
    user_id: &str,
    agent_id: Option<&str>,
    host: &str,
) -> Result<AllowRow, sqlx::Error> {
    let mut tx = begin_change(d, user_id).await?;
    if store::insert_allow_in(&mut tx, user_id, agent_id, host, SOURCE_USER).await? {
        let payload = json!({
            "host": host, "agent_id": agent_id, "source": SOURCE_USER, "changed_by": user_id,
        });
        let ids = (&*new_ulid(), user_id, agent_id);
        store::insert_user_event(&mut tx, ids, EVENT_ALLOW_ADDED, &payload).await?;
    }
    let row = store::find_allow_in(&mut tx, agent_id, host, SOURCE_USER).await?;
    tx.commit().await?;
    Ok(row)
}

/// Allows one exact host. A repeat answers the existing entry and writes nothing. An entry for
/// all agents (empty `agent_id`) needs a step-up.
pub async fn add_destination_allow(
    d: &Deps,
    req: AddDestinationAllowRequest,
) -> Result<DestinationAllow, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let agent_id = checked_scope(d, &actor.user_id, &req.agent_id).await?;
    // An entry for all agents lifts the gate for every agent, so it needs the step-up skip-all
    // needs; an entry for one of the user's agents stays free.
    if agent_id.is_none() && !actor.step_up {
        return Err(Status::failed_precondition("step_up_required"));
    }
    let host = exact_host(d, &req.host).await?;
    let row = store_entry(d, &actor.user_id, agent_id, &host).await;
    Ok(to_pb(row.map_err(|e| store_err(&e))?))
}

async fn delete_entry(d: &Deps, user_id: &str, id: &str) -> Result<bool, sqlx::Error> {
    let mut tx = begin_change(d, user_id).await?;
    let rows = store::delete_allow_in(&mut tx, id).await?;
    let Some(row) = rows.first() else {
        tx.rollback().await?;
        return Ok(false);
    };
    let agent_id = row.agent_id.as_deref();
    let mut sources: Vec<&str> = rows.iter().map(|r| r.source.as_str()).collect();
    sources.sort_unstable();
    let payload = json!({
        "host": row.host, "agent_id": agent_id, "sources": sources, "changed_by": user_id,
    });
    let ids = (&*new_ulid(), user_id, agent_id);
    store::insert_user_event(&mut tx, ids, EVENT_ALLOW_REMOVED, &payload).await?;
    tx.commit().await?;
    Ok(true)
}

/// Revokes one of the user's entries: its host in its scope, from every source that holds it.
pub async fn remove_destination_allow(
    d: &Deps,
    req: RemoveDestinationAllowRequest,
) -> Result<RemoveDestinationAllowResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    check_uuid(&req.id)?;
    let removed = delete_entry(d, &actor.user_id, &req.id).await;
    if removed.map_err(|e| store_err(&e))? {
        Ok(RemoveDestinationAllowResponse {})
    } else {
        Err(Status::not_found("entry_not_found"))
    }
}

/// Reads the user's allowlist, in any gate mode: shadow lets a person prepare before flipping.
pub async fn list_destination_allow(
    d: &Deps,
    req: ListDestinationAllowRequest,
) -> Result<ListDestinationAllowResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let rows = d.store.list_destination_allow(&actor.user_id).await;
    let rows = rows.map_err(|e| store_err(&e))?;
    Ok(ListDestinationAllowResponse {
        entries: rows.into_iter().map(to_pb).collect(),
    })
}
