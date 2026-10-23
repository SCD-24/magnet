//! The `Desktop` gRPC service. Only the Computer Runtime may call it.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::desktop_server::{Desktop, DesktopServer};
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, AgentInputResponse, EnsureDesktopRequest, EnsureDesktopResponse,
    SetControlRequest, SetControlResponse, StopDesktopRequest, StopDesktopResponse,
    StreamDesktopRequest,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Response, Status, Streaming};

use crate::desktop::{DesktopManager, DesktopRequest};
use crate::error::DesktopError;
use crate::shared::VmKind;
use crate::stream;

/// Workload path of the Computer Runtime, the only permitted caller.
pub const COMPUTER_RUNTIME_WORKLOAD: &str = "/computer-runtime";
/// Env prefix for `VM_DAEMON_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "VM_DAEMON";

/// The `Desktop` service.
pub struct DesktopService {
    manager: Arc<DesktopManager>,
}

impl DesktopService {
    /// Creates the service.
    #[must_use]
    pub fn new(manager: Arc<DesktopManager>) -> Self {
        Self { manager }
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> DesktopServer<Self> {
        DesktopServer::new(self)
    }
}

/// Refuses every workload except the Computer Runtime.
pub fn check_caller(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == COMPUTER_RUNTIME_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

fn status_of(e: &DesktopError) -> Status {
    if let DesktopError::InvalidArgument(m) = e {
        Status::invalid_argument(m.clone())
    } else if matches!(e, DesktopError::ControlHeldByUser) {
        Status::failed_precondition("control_held_by_user")
    } else {
        tracing::error!(error = %e, "desktop provisioning failed");
        Status::internal("desktop_failed")
    }
}

fn vm_kind(kind: i32) -> Result<VmKind, Status> {
    match PbKind::try_from(kind) {
        Ok(PbKind::Shared) => Ok(VmKind::Shared),
        Ok(PbKind::Isolated) => Ok(VmKind::Isolated),
        _ => Err(Status::invalid_argument("kind is required")),
    }
}

#[tonic::async_trait]
impl Desktop for DesktopService {
    async fn ensure_desktop(
        &self,
        request: Request<EnsureDesktopRequest>,
    ) -> Result<Response<EnsureDesktopResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        let info = self
            .manager
            .ensure(&DesktopRequest {
                kind: vm_kind(r.kind)?,
                agent_id: r.agent_id,
                shared_enabled: r.shared_enabled,
                display: r.display,
            })
            .await
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(EnsureDesktopResponse {
            user: info.user,
            display: info.display,
            vnc_socket: info.vnc_socket,
        }))
    }

    async fn stop_desktop(
        &self,
        request: Request<StopDesktopRequest>,
    ) -> Result<Response<StopDesktopResponse>, Status> {
        authorize(&request)?;
        self.manager
            .stop(&request.into_inner().agent_id)
            .await
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(StopDesktopResponse {}))
    }

    async fn set_control(
        &self,
        request: Request<SetControlRequest>,
    ) -> Result<Response<SetControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        self.manager
            .set_control(&r.agent_id, r.held_by_user)
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(SetControlResponse {}))
    }

    async fn agent_input(
        &self,
        request: Request<AgentInputRequest>,
    ) -> Result<Response<AgentInputResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        self.manager
            .agent_input(&r.agent_id, r.display, &r.kind, &r.args)
            .await
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(AgentInputResponse {}))
    }

    type StreamDesktopStream = stream::Outbound;

    async fn stream_desktop(
        &self,
        request: Request<Streaming<StreamDesktopRequest>>,
    ) -> Result<Response<Self::StreamDesktopStream>, Status> {
        authorize(&request)?;
        let mut inbound = request.into_inner();
        let first = inbound
            .message()
            .await?
            .ok_or_else(|| Status::invalid_argument("first message must name the agent"))?;
        let path = self
            .manager
            .vnc_socket(&first.agent_id)
            .map_err(|e| status_of(&e))?;
        let io = stream::connect(&path).await?;
        Ok(Response::new(stream::relay_from(io, first, inbound)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_computer_runtime_is_allowed() {
        let ok = SpiffeId::parse("spiffe://magnet.local/computer-runtime").unwrap();
        assert!(check_caller(&ok).is_ok());
        for uri in [
            "spiffe://magnet.local/platform-api",
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "spiffe://magnet.local/computer-runtime/x",
        ] {
            let err = check_caller(&SpiffeId::parse(uri).unwrap()).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
        }
    }

    #[test]
    fn kind_is_required() {
        assert!(vm_kind(0).is_err());
        assert!(vm_kind(99).is_err());
        assert_eq!(vm_kind(PbKind::Shared as i32).unwrap(), VmKind::Shared);
    }
}
