//! `SetAgentOverride`, `SetSkipAll`, `SetAgentSkipAll` and `GetGateSwitches`. The acting user comes
//! only from the OIDC token the guard validates itself; the gRPC caller (the Platform API) is merely
//! allowed to relay it. No proposal, worker, definition, skill or imported config reaches these.

use guard_proto::guard::v1::{
    GetAgentPrincipalRequest, GetGateSwitchesRequest, GetGateSwitchesResponse,
    SetAgentOverrideRequest, SetAgentOverrideResponse, SetAgentSkipAllRequest,
    SetAgentSkipAllResponse, SetSkipAllRequest, SetSkipAllResponse,
};
use serde_json::json;
use tonic::Status;

use super::approval::authenticate;
use super::check_egress::principal_status;
use super::convert::{is_ulid, new_ulid, store_err};
use super::Deps;
use crate::store::{self, Tx};

/// Event noting a change of the user's skip-all.
const EVENT_SKIP_ALL: &str = "policy.skip_all_changed";
/// Event noting a change of one agent's override.
const EVENT_AGENT_OVERRIDE: &str = "policy.agent_override_changed";
/// Event noting a change of one agent's skip-all.
const EVENT_AGENT_SKIP_ALL: &str = "policy.agent_skip_all_changed";

/// Serializes one user's switch changes, so a change and its grant clearing are seen once.
async fn begin_change(d: &Deps, user_id: &str) -> Result<Tx, sqlx::Error> {
    let mut tx = d.store.begin(user_id).await?;
    store::lock_request(&mut tx, &format!("gate_switch:{user_id}")).await?;
    Ok(tx)
}

/// Stores skip-all, clears the user's run grants when it goes off, and appends the event, all or
/// nothing. A repeat of the stored value changes nothing and writes nothing.
async fn change_skip_all(d: &Deps, user_id: &str, enabled: bool) -> Result<(), sqlx::Error> {
    let mut tx = begin_change(d, user_id).await?;
    if store::skip_all_in(&mut tx, user_id).await? == enabled {
        return tx.rollback().await;
    }
    store::set_skip_all_in(&mut tx, user_id, enabled).await?;
    let cleared = if enabled {
        0
    } else {
        store::clear_user_run_grants(&mut tx, user_id).await?
    };
    let payload = json!({"enabled": enabled, "changed_by": user_id, "grants_cleared": cleared});
    let ids = (&*new_ulid(), user_id, None);
    store::insert_user_event(&mut tx, ids, EVENT_SKIP_ALL, &payload).await?;
    tx.commit().await
}

/// [`change_skip_all`] for one agent's override and that agent's run grants.
async fn change_override(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
    enabled: bool,
) -> Result<(), sqlx::Error> {
    let mut tx = begin_change(d, user_id).await?;
    if store::agent_override_in(&mut tx, user_id, agent_id).await? == enabled {
        return tx.rollback().await;
    }
    store::set_agent_override_in(&mut tx, user_id, agent_id, enabled).await?;
    let cleared = if enabled {
        0
    } else {
        store::clear_agent_run_grants(&mut tx, user_id, agent_id).await?
    };
    let payload = json!({
        "agent_id": agent_id, "enabled": enabled, "changed_by": user_id, "grants_cleared": cleared,
    });
    let ids = (&*new_ulid(), user_id, Some(agent_id));
    store::insert_user_event(&mut tx, ids, EVENT_AGENT_OVERRIDE, &payload).await?;
    tx.commit().await
}

/// [`change_override`] for one agent's skip-all, which leaves the agent's override as it is.
async fn change_agent_skip_all(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
    enabled: bool,
) -> Result<(), sqlx::Error> {
    let mut tx = begin_change(d, user_id).await?;
    if store::agent_skip_all_in(&mut tx, user_id, agent_id).await? == enabled {
        return tx.rollback().await;
    }
    store::set_agent_skip_all_in(&mut tx, user_id, agent_id, enabled).await?;
    let cleared = if enabled {
        0
    } else {
        store::clear_agent_run_grants(&mut tx, user_id, agent_id).await?
    };
    let payload = json!({
        "agent_id": agent_id, "enabled": enabled, "changed_by": user_id, "grants_cleared": cleared,
    });
    let ids = (&*new_ulid(), user_id, Some(agent_id));
    store::insert_user_event(&mut tx, ids, EVENT_AGENT_SKIP_ALL, &payload).await?;
    tx.commit().await
}

/// Turns the user's skip-all on or off. Turning it on lifts more than any one approval, so it needs
/// the step-up a high-risk approval needs; turning it off only reduces access and needs none.
pub async fn set_skip_all(d: &Deps, req: SetSkipAllRequest) -> Result<SetSkipAllResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    if req.enabled && !actor.step_up {
        return Err(Status::failed_precondition("step_up_required"));
    }
    let changed = change_skip_all(d, &actor.user_id, req.enabled).await;
    changed.map_err(|e| store_err(&e))?;
    Ok(SetSkipAllResponse {
        enabled: req.enabled,
    })
}

/// Turns one agent's override on or off; the agent must be the user's. Turning it on lifts the
/// destination gate for that agent, so it needs the step-up skip-all needs; turning it off none.
pub async fn set_agent_override(
    d: &Deps,
    req: SetAgentOverrideRequest,
) -> Result<SetAgentOverrideResponse, Status> {
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    let actor = authenticate(d, &req.user_oidc_token).await?;
    if req.enabled && !actor.step_up {
        return Err(Status::failed_precondition("step_up_required"));
    }
    let lookup = GetAgentPrincipalRequest {
        user_id: actor.user_id.clone(),
        agent_id: req.agent_id.clone(),
    };
    let found = d.principals.get_agent_principal(lookup).await;
    found.map_err(|e| principal_status(&e))?;
    let changed = change_override(d, &actor.user_id, &req.agent_id, req.enabled).await;
    changed.map_err(|e| store_err(&e))?;
    Ok(SetAgentOverrideResponse {
        enabled: req.enabled,
    })
}

/// Turns one agent's skip-all on or off; the agent must be the user's. Turning it on needs the
/// step-up the user's skip-all needs, since it lifts that and the taint ask; turning it off none.
pub async fn set_agent_skip_all(
    d: &Deps,
    req: SetAgentSkipAllRequest,
) -> Result<SetAgentSkipAllResponse, Status> {
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    let actor = authenticate(d, &req.user_oidc_token).await?;
    if req.enabled && !actor.step_up {
        return Err(Status::failed_precondition("step_up_required"));
    }
    let lookup = GetAgentPrincipalRequest {
        user_id: actor.user_id.clone(),
        agent_id: req.agent_id.clone(),
    };
    let found = d.principals.get_agent_principal(lookup).await;
    found.map_err(|e| principal_status(&e))?;
    let changed = change_agent_skip_all(d, &actor.user_id, &req.agent_id, req.enabled).await;
    changed.map_err(|e| store_err(&e))?;
    Ok(SetAgentSkipAllResponse {
        enabled: req.enabled,
    })
}

/// Reads the user's switches, in any gate mode: this is what the settings page shows.
pub async fn get_gate_switches(
    d: &Deps,
    req: GetGateSwitchesRequest,
) -> Result<GetGateSwitchesResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let found = d.store.list_gate_switches(&actor.user_id).await;
    let (skip_all, override_agent_ids, skip_all_agent_ids) = found.map_err(|e| store_err(&e))?;
    Ok(GetGateSwitchesResponse {
        skip_all,
        override_agent_ids,
        gate_mode: d.gate_mode.as_str().to_string(),
        skip_all_agent_ids,
    })
}
