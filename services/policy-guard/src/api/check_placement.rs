//! `CheckAgentPlacement`: whether an agent's computer is the VM a connection came from. For the
//! egress proxy's workload only.
//!
//! The proxy reads the agent of a VM connection from a line the guest writes (the VM daemon maps the
//! connecting uid to `agent-<ulid>` through the guest's own `/etc/passwd`), so a root agent can name
//! any agent of its user. The VM id and the user come from the host relay and cannot be forged by
//! the guest; this answer is the host-side fact that bounds the guest's claim. An isolated VM is
//! placed for its own agent only; the shared VM for each agent of the user whose settings are not
//! isolated. A fact that cannot be read answers `UNAVAILABLE`, never placed.
//!
//! `attached_secrets` bounds what a placed claim is worth. On the shared VM every agent of the user
//! runs as a sibling, and root in the guest can run as any of them (#804 item D), so the agent line
//! proves nothing there and the answer is false whether or not root is on (#45): the proxy adds a
//! secret attached to an agent only while a secret window of that agent is open. An isolated VM has
//! no sibling, so its own agent keeps them. `shared_root` says only whether root can act as a
//! sibling on the shared VM now or since its disk was replaced; the proxy logs it, and it never
//! changes `attached_secrets`.

use guard_proto::guard::v1::{
    CheckAgentPlacementRequest, CheckAgentPlacementResponse, GetAgentPrincipalRequest,
};
use tonic::Status;

use super::check_egress::principal_status;
use super::convert::{is_ulid, is_user_id, store_err};
use super::Deps;

/// Answers whether `req.agent_id` of `req.user_id` is placed on `req.vm_id`, after the ids and the
/// agent's ownership are checked. An agent the user does not own is `NOT_FOUND`.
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
