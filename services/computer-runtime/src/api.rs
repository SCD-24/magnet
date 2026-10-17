//! The `Computer` gRPC service.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use guard_proto::computer::v1::computer_server::{Computer, ComputerServer};
use guard_proto::computer::v1::{
    AcquireControlRequest, ControlLock, ControlResponse, EnsureRunningRequest,
    EnsureRunningResponse, GetControlRequest, GetStatusRequest, GetStatusResponse,
    OpenStreamRequest, OpenStreamResponse, ReleaseControlRequest, RequestControlRequest,
    ResetRequest, ResetResponse, SleepRequest, SleepResponse,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status, Streaming};

use crate::control::{Action, Control, ControlState, LockRow};
use crate::desktop::{DesktopStream, STREAM_BUFFER};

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

/// Validates the first `OpenStream` message into the VM key and the agent whose desktop to open.
/// Unlike the lifecycle RPCs, a shared VM also needs the agent, since it hosts many desktops.
fn stream_target(first: &OpenStreamRequest) -> Result<(VmKey, String), Status> {
    if !is_ulid(&first.agent_id) {
        return Err(Status::invalid_argument("agent_id must be a ULID"));
    }
    let key_agent = if first.kind == guard_proto::computer::v1::VmKind::Shared as i32 {
        ""
    } else {
        first.agent_id.as_str()
    };
    let key = vm_key(&first.user_id, key_agent, first.kind)?;
    Ok((key, first.agent_id.clone()))
}

/// Pumps bytes between the gRPC streams and the desktop until either side ends.
fn relay(
    stream: DesktopStream,
    mut inbound: Streaming<OpenStreamRequest>,
    control: Arc<Control>,
    user_id: String,
    agent_id: String,
) -> ReceiverStream<Result<OpenStreamResponse, Status>> {
    let DesktopStream {
        to_desktop,
        mut from_desktop,
    } = stream;
    let (out_tx, out_rx) = mpsc::channel(STREAM_BUFFER);
    let (c, u, a) = (control.clone(), user_id.clone(), agent_id.clone());
    tokio::spawn(async move {
        while let Ok(Some(m)) = inbound.message().await {
            if m.data.is_empty() {
                continue;
            }
            // Bytes from the viewer count as the user being active on a user-held desktop.
            c.activity(&u, &a).await;
            if to_desktop.send(m.data).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(data) = from_desktop.recv().await {
            if out_tx.send(Ok(OpenStreamResponse { data })).await.is_err() {
                break;
            }
        }
        control.viewer_closed(&user_id, &agent_id).await;
    });
    ReceiverStream::new(out_rx)
}

/// The wire form of a lock state.
#[must_use]
pub fn lock_of(state: ControlState) -> ControlLock {
    match state {
        ControlState::Agent => ControlLock::Agent,
        ControlState::User => ControlLock::User,
        ControlState::HandoffPending => ControlLock::HandoffPending,
        ControlState::Requested => ControlLock::Requested,
    }
}

fn control_response(row: &LockRow) -> ControlResponse {
    ControlResponse {
        agent_id: row.agent_id.clone(),
        lock: lock_of(row.state) as i32,
        lock_version: row.version,
        expires_at: row.expires_at.unwrap_or(0),
    }
}

/// Validates the `(user_id, agent_id)` of a control request.
fn control_target(user_id: &str, agent_id: &str) -> Result<(), Status> {
    if !is_ulid(user_id) {
        return Err(Status::invalid_argument("user_id must be a ULID"));
    }
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id must be a ULID"));
    }
    Ok(())
}

/// A request's `expected_version` as the optional version check (0 or less: no check).
fn expected(v: i32) -> Option<i32> {
    (v > 0).then_some(v)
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
        let lock = if r.agent_id.is_empty() {
            (ControlLock::Agent, 0)
        } else {
            let l = self.lifecycle.control.get(&r.user_id, &r.agent_id).await?;
            (lock_of(l.state), l.version)
        };
        Ok(Response::new(GetStatusResponse {
            eta_seconds: eta_seconds(&row),
            restore_path: RestorePath::of(Some(row.state)).to_proto() as i32,
            shared_enabled: row.shared_enabled,
            lock: lock.0 as i32,
            lock_version: lock.1,
            version: row.version,
            state: row.state.to_proto() as i32,
            kind: row.kind.to_proto() as i32,
            agent_id: row.agent_id.unwrap_or_default(),
            user_id: row.user_id,
            vm_id: row.id,
        }))
    }

    type OpenStreamStream = ReceiverStream<Result<OpenStreamResponse, Status>>;

    async fn open_stream(
        &self,
        request: Request<Streaming<OpenStreamRequest>>,
    ) -> Result<Response<Self::OpenStreamStream>, Status> {
        authorize(&request)?;
        let mut inbound = request.into_inner();
        let first = inbound
            .message()
            .await?
            .ok_or_else(|| Status::invalid_argument("first message must name the desktop"))?;
        let (key, agent_id) = stream_target(&first)?;
        let stream = self.lifecycle.open_stream(&key, &agent_id).await?;
        let control = self.lifecycle.control.clone();
        control.viewer_opened(&key.user_id, &agent_id).await;
        Ok(Response::new(relay(
            stream,
            inbound,
            control,
            key.user_id.clone(),
            agent_id,
        )))
    }

    async fn get_control(
        &self,
        request: Request<GetControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        control_target(&r.user_id, &r.agent_id)?;
        let row = self.lifecycle.control.get(&r.user_id, &r.agent_id).await?;
        Ok(Response::new(control_response(&row)))
    }

    async fn acquire_control(
        &self,
        request: Request<AcquireControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        control_target(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .control
            .apply(
                &r.user_id,
                &r.agent_id,
                Action::TakeOver,
                expected(r.expected_version),
            )
            .await?;
        Ok(Response::new(control_response(&row)))
    }

    async fn release_control(
        &self,
        request: Request<ReleaseControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        control_target(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .control
            .apply(
                &r.user_id,
                &r.agent_id,
                Action::HandBack,
                expected(r.expected_version),
            )
            .await?;
        Ok(Response::new(control_response(&row)))
    }

    async fn request_control(
        &self,
        request: Request<RequestControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        control_target(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .control
            .apply(&r.user_id, &r.agent_id, Action::Request, None)
            .await?;
        Ok(Response::new(control_response(&row)))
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

    #[test]
    fn stream_targets_name_the_agent_for_both_kinds() {
        let req = |kind: PbKind, agent: &str| OpenStreamRequest {
            user_id: USER.into(),
            agent_id: agent.into(),
            kind: kind as i32,
            data: Vec::new(),
        };
        let (shared, agent) = stream_target(&req(PbKind::Shared, AGENT)).unwrap();
        assert_eq!((shared.agent_id, agent.as_str()), (None, AGENT));
        let (iso, _) = stream_target(&req(PbKind::Isolated, AGENT)).unwrap();
        assert_eq!(iso.agent_id.as_deref(), Some(AGENT));
        for bad in [
            req(PbKind::Shared, ""),
            req(PbKind::Isolated, "nope"),
            req(PbKind::Unspecified, AGENT),
        ] {
            let err = stream_target(&bad).unwrap_err();
            assert_eq!(err.code(), tonic::Code::InvalidArgument);
        }
    }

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
