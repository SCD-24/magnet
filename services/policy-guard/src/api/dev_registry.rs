use guard_proto::guard::v1::{
    CheckRegistryHostRequest, CheckRegistryHostResponse, GetAgentPrincipalRequest,
};
use tonic::Status;

use super::check_egress::{exact_host, principal_status};
use super::convert::{is_ulid, is_user_id, store_err};
use super::Deps;

async fn checked_host(d: &Deps, req: &CheckRegistryHostRequest) -> Result<String, Status> {
    if !is_user_id(&req.user_id) {
        return Err(Status::invalid_argument("user_id_must_be_ulid"));
    }
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    let lookup = GetAgentPrincipalRequest {
        user_id: req.user_id.clone(),
        agent_id: req.agent_id.clone(),
    };
    let (found, host) = tokio::join!(
        d.principals.get_agent_principal(lookup),
        exact_host(d, &req.host)
    );
    found.map_err(|e| principal_status(&e))?;
    host
}

pub async fn handle(
    d: &Deps,
    req: CheckRegistryHostRequest,
) -> Result<CheckRegistryHostResponse, Status> {
    let host = checked_host(d, &req).await?;
    let (hosts, attended) = tokio::join!(
        d.store.dev_registry_hosts(&req.user_id),
        d.store.dev_agent_attended(&req.user_id, &req.agent_id)
    );
    let added = hosts.map_err(|e| store_err(&e))?.contains(&host);
    let attended = attended.map_err(|e| store_err(&e))?;
    let allowed = added && attended;
    tracing::info!(event = "dev_registry_host", agent_id = %req.agent_id, allowed, "registry host");
    Ok(CheckRegistryHostResponse { allowed })
}
