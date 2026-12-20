use guard_proto::guard::v1::{ActionKind, ActionRequest};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Status};

use crate::config::{AGENT_RUNTIME_WORKLOAD, CHANNEL_GATEWAY_WORKLOAD, PLATFORM_API_WORKLOAD};

pub(super) fn caller_of<T>(request: &Request<T>) -> Result<String, Status> {
    let peer = peer_spiffe_id(request)?;
    let id = peer
        .agent_id()
        .map_err(|e| Status::permission_denied(e.to_string()))?;
    Ok(id.to_string())
}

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

pub fn check_platform_api(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == PLATFORM_API_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

pub fn check_channel_gateway(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == CHANNEL_GATEWAY_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

pub(super) fn require_platform_api<T>(request: &Request<T>) -> Result<(), Status> {
    check_platform_api(&peer_spiffe_id(request)?)
}
