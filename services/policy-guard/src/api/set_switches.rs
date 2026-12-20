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

const EVENT_SKIP_ALL: &str = "policy.skip_all_changed";
const EVENT_AGENT_OVERRIDE: &str = "policy.agent_override_changed";
const EVENT_AGENT_SKIP_ALL: &str = "policy.agent_skip_all_changed";

async fn begin_change(d: &Deps, user_id: &str) -> Result<Tx, sqlx::Error> {
    let mut tx = d.store.begin(user_id).await?;
    store::lock_request(&mut tx, &format!("gate_switch:{user_id}")).await?;
    Ok(tx)
}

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
