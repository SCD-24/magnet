//! `CheckRegistryHost`: whether an agent's install traffic may reach a registry host that is not on
//! the deployment's fixed list. For the egress proxy's workload only.
//!
//! Only a host the user added (setting `registry_hosts`) is ever allowed, and only while the agent
//! runs attended. Both facts are read on every call; a failed read of either answers `UNAVAILABLE`,
//! never allowed. No decision is recorded, and the host list is never logged.

use guard_proto::guard::v1::{
    CheckRegistryHostRequest, CheckRegistryHostResponse, GetAgentPrincipalRequest,
};
use tonic::Status;

use super::check_egress::{exact_host, principal_status};
use super::convert::{is_ulid, is_user_id, store_err};
use super::Deps;

/// The normalized exact host, after the ids and the agent's ownership are checked. The principal's
/// error is applied first, so it wins over `host_not_exact`.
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

/// Allowed only when the host is one the user added and the agent runs attended. Both reads are
/// made on every call; an error of either is `UNAVAILABLE`.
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
