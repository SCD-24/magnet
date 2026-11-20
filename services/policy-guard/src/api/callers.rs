//! Who may call a handler: the caller's agent id, the proposer of a single action, and the
//! workload checks of the Platform API and the channel gateway.

use guard_proto::guard::v1::{ActionKind, ActionRequest};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Status};

use crate::config::{AGENT_RUNTIME_WORKLOAD, CHANNEL_GATEWAY_WORKLOAD, PLATFORM_API_WORKLOAD};

/// The agent id of the calling SVID.
pub(super) fn caller_of<T>(request: &Request<T>) -> Result<String, Status> {
    let peer = peer_spiffe_id(request)?;
    let id = peer
        .agent_id()
        .map_err(|e| Status::permission_denied(e.to_string()))?;
    Ok(id.to_string())
}

/// The agent a single proposal acts for: the agent runtime may only propose messages and
/// delegations, on behalf of the request's agent; any other peer must be that agent itself.
pub(super) fn proposer_of(peer: &SpiffeId, req: &ActionRequest) -> Result<String, Status> {
    let runtime_only = req.kind == ActionKind::Message as i32
        || req.kind == ActionKind::Delegate as i32
        || req.kind == ActionKind::SpawnSubagent as i32;
    if peer.workload() == AGENT_RUNTIME_WORKLOAD {
        if runtime_only {
            return Ok(req.agent_id.clone());
        }
        return Err(Status::permission_denied("caller_not_allowed"));
    }
    if runtime_only {
        return Err(Status::permission_denied("caller_not_allowed"));
    }
    peer.agent_id()
        .map(str::to_string)
        .map_err(|e| Status::permission_denied(e.to_string()))
}

/// Refuses every workload except the Platform API.
pub fn check_platform_api(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == PLATFORM_API_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the channel gateway.
pub fn check_channel_gateway(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == CHANNEL_GATEWAY_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every caller except the Platform API.
pub(super) fn require_platform_api<T>(request: &Request<T>) -> Result<(), Status> {
    check_platform_api(&peer_spiffe_id(request)?)
}
