//! The `Computer` gRPC service.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use guard_proto::computer::v1::computer_server::{Computer, ComputerServer};
use guard_proto::computer::v1::{
    EnsureRunningRequest, EnsureRunningResponse, GetStatusRequest, GetStatusResponse, ResetRequest,
    ResetResponse, SleepRequest, SleepResponse,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Response, Status};

use crate::config::{ALLOWED_CALLERS, ETA_COLD_SECS, ETA_RESTORE_SECS, ETA_RESUME_SECS};
use crate::lifecycle::Lifecycle;
use crate::machine::{RestorePath, VmKind};
use crate::store::{VmKey, VmRow};

/// Length of a ULID string.
const ULID_LEN: usize = 26;
/// Crockford base32 alphabet used by ULIDs.
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// The `Computer` service.
pub struct ComputerService {
    lifecycle: Arc<Lifecycle>,
}

impl ComputerService {
    /// Creates the service.
    #[must_use]
    pub fn new(lifecycle: Arc<Lifecycle>) -> Self {
        Self { lifecycle }
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> ComputerServer<Self> {
        ComputerServer::new(self)
    }
}

/// Refuses every workload except the Platform API and the Agent Runtime.
pub fn check_caller(peer: &SpiffeId) -> Result<(), Status> {
    if ALLOWED_CALLERS.contains(&peer.workload()) {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN
        && s.chars().all(|c| ULID_ALPHABET.contains(c))
        && s.starts_with(|c: char| ('0'..='7').contains(&c))
}

/// Validates a request's `(user_id, agent_id, kind)` into a [`VmKey`].
fn vm_key(user_id: &str, agent_id: &str, kind: i32) -> Result<VmKey, Status> {
    if !is_ulid(user_id) {
        return Err(Status::invalid_argument("user_id must be a ULID"));
    }
    match VmKind::from_proto(kind) {
        Some(VmKind::Shared) if agent_id.is_empty() => Ok(VmKey {
            user_id: user_id.to_string(),
            kind: VmKind::Shared,
            agent_id: None,
        }),
        Some(VmKind::Shared) => Err(Status::invalid_argument(
            "agent_id must be empty for a shared VM",
        )),
        Some(VmKind::Isolated) if is_ulid(agent_id) => Ok(VmKey {
            user_id: user_id.to_string(),
            kind: VmKind::Isolated,
            agent_id: Some(agent_id.to_string()),
        }),
        Some(VmKind::Isolated) => Err(Status::invalid_argument(
            "agent_id must be a ULID for an isolated VM",
        )),
        None => Err(Status::invalid_argument("kind is required")),
    }
}

/// Estimated seconds until `row` is RUNNING.
#[must_use]
pub fn eta_seconds(row: &VmRow) -> i32 {
    match RestorePath::of(Some(row.state)) {
        RestorePath::None => 0,
        RestorePath::Resume => ETA_RESUME_SECS,
        RestorePath::Restore => ETA_RESTORE_SECS,
        RestorePath::Cold => ETA_COLD_SECS,
    }
}

#[tonic::async_trait]
impl Computer for ComputerService {
    async fn ensure_running(
        &self,
        request: Request<EnsureRunningRequest>,
    ) -> Result<Response<EnsureRunningResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        let row = self
            .lifecycle
            .ensure_running(&vm_key(&r.user_id, &r.agent_id, r.kind)?)
            .await?;
        Ok(Response::new(EnsureRunningResponse {
            eta_seconds: eta_seconds(&row),
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    async fn get_status(
        &self,
        request: Request<GetStatusRequest>,
    ) -> Result<Response<GetStatusResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        let row = self
            .lifecycle
            .status(&vm_key(&r.user_id, &r.agent_id, r.kind)?)
            .await?;
        Ok(Response::new(GetStatusResponse {
            eta_seconds: eta_seconds(&row),
            restore_path: RestorePath::of(Some(row.state)).to_proto() as i32,
            shared_enabled: row.shared_enabled,
            version: row.version,
            state: row.state.to_proto() as i32,
            kind: row.kind.to_proto() as i32,
            agent_id: row.agent_id.unwrap_or_default(),
            user_id: row.user_id,
            vm_id: row.id,
        }))
    }

    async fn sleep(
        &self,
        request: Request<SleepRequest>,
    ) -> Result<Response<SleepResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        let row = self
            .lifecycle
            .sleep(&vm_key(&r.user_id, &r.agent_id, r.kind)?)
            .await?;
        Ok(Response::new(SleepResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    async fn reset(
        &self,
        request: Request<ResetRequest>,
    ) -> Result<Response<ResetResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        let row = self
            .lifecycle
            .reset(&vm_key(&r.user_id, &r.agent_id, r.kind)?)
            .await?;
        Ok(Response::new(ResetResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use guard_proto::computer::v1::VmKind as PbKind;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    fn peer(uri: &str) -> Result<(), Status> {
        check_caller(&SpiffeId::parse(uri).unwrap())
    }

    #[test]
    fn platform_api_and_agent_runtime_are_allowed() {
        assert!(peer("spiffe://magnet.local/platform-api").is_ok());
        assert!(peer("spiffe://magnet.local/agent-runtime").is_ok());
    }

    #[test]
    fn every_other_caller_is_permission_denied() {
        let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
        for uri in [
            agent,
            "spiffe://magnet.local/egress-proxy",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/platform-api/x",
        ] {
            let err = peer(uri).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn shared_keys_have_no_agent_and_isolated_keys_need_one() {
        let shared = vm_key(USER, "", PbKind::Shared as i32).unwrap();
        assert_eq!(shared.agent_id, None);
        let iso = vm_key(USER, AGENT, PbKind::Isolated as i32).unwrap();
        assert_eq!(iso.agent_id.as_deref(), Some(AGENT));
        for bad in [
            vm_key(USER, AGENT, PbKind::Shared as i32),
            vm_key(USER, "", PbKind::Isolated as i32),
            vm_key(USER, "nope", PbKind::Isolated as i32),
            vm_key("nope", "", PbKind::Shared as i32),
            vm_key(USER, "", PbKind::Unspecified as i32),
            vm_key(USER, "", 99),
        ] {
            assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
        }
    }
}
