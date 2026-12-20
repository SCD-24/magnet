use guard_proto::guard::v1::{
    CheckAgentPlacementRequest, CheckAgentPlacementResponse, GetAgentPrincipalRequest,
};
use tonic::Status;

use super::check_egress::principal_status;
use super::convert::{is_ulid, is_user_id, store_err};
use super::Deps;

pub async fn handle(
    d: &Deps,
    req: CheckAgentPlacementRequest,
) -> Result<CheckAgentPlacementResponse, Status> {
    if !is_user_id(&req.user_id) {
        return Err(Status::invalid_argument("user_id_must_be_ulid"));
    }
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    if !is_ulid(&req.vm_id) {
        return Err(Status::invalid_argument("vm_id_must_be_ulid"));
    }
    let lookup = GetAgentPrincipalRequest {
        user_id: req.user_id.clone(),
        agent_id: req.agent_id.clone(),
    };
    d.principals
        .get_agent_principal(lookup)
        .await
        .map_err(|e| principal_status(&e))?;
    let placement = d
        .store
        .agent_placement(&req.user_id, &req.agent_id, &req.vm_id)
        .await
        .map_err(|e| store_err(&e))?;
    let placed = placement.is_some();
    if !placed {
        tracing::warn!(
            event = "agent_not_placed",
            agent_id = %req.agent_id,
            vm_id = %req.vm_id,
            "an agent was claimed by a VM it is not placed on"
        );
    }
    Ok(CheckAgentPlacementResponse {
        placed,
        attached_secrets: placement.is_some_and(|p| p.attached_secrets),
        shared_root: placement.is_some_and(|p| p.shared_root),
    })
}
