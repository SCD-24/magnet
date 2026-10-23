//! The `Computer` gRPC service.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use guard_proto::computer::v1::computer_server::{Computer, ComputerServer};
use guard_proto::computer::v1::{
    AcquireControlRequest, CommitSharedFileRequest, ComputerSettings, ControlLock, ControlResponse,
    DeleteSharedFileRequest, DeleteSharedFileResponse, EnsureRunningRequest, EnsureRunningResponse,
    ExecuteComputerActionRequest, ExecuteComputerActionResponse, ExecuteFileActionRequest,
    ExecuteFileActionResponse, GetComputerSettingsRequest, GetControlRequest, GetStatusRequest,
    GetStatusResponse, ListSharedChangesRequest, ListSharedChangesResponse, MoveSharedFileRequest,
    OpenStreamRequest, OpenStreamResponse, PutSharedFileRequest, PutSharedFileResponse,
    ReleaseControlRequest, RequestControlRequest, ResetRequest, ResetResponse,
    SharedFile as PbSharedFile, SharedFileChange, SharedFileResponse, SleepRequest, SleepResponse,
    UpdateComputerSettingsRequest,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status, Streaming};

use crate::control::{Action, Control, ControlState, LockRow};
use crate::desktop::{DesktopStream, STREAM_BUFFER};

use crate::config::{
    AGENT_WORKER_WORKLOAD, ALLOWED_CALLERS, ETA_COLD_SECS, ETA_RESTORE_SECS, ETA_RESUME_SECS,
    VM_WORKLOAD_PREFIX,
};
use crate::execute::{hash_of, input_of, ActionRequest, Outcome, STATUS_EXECUTED};
use crate::files::{action_of, FileActions, FileOutcome};
use crate::lifecycle::Lifecycle;
use crate::machine::RestorePath;
use crate::settings::{Change, Settings};
use crate::shared::{Caller, SharedError, SharedFile, SharedFiles};
use crate::store::VmRow;

/// Length of a ULID string.
const ULID_LEN: usize = 26;

/// The system user id: server-side context only; it must never come from a request.
const SYSTEM_USER_ID: &str = "00000000000000000000000000";
/// Crockford base32 alphabet used by ULIDs.
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// The `Computer` service.
pub struct ComputerService {
    lifecycle: Arc<Lifecycle>,
    shared: Option<Arc<SharedFiles>>,
    files: Option<Arc<FileActions>>,
}

impl ComputerService {
    /// Creates the service.
    #[must_use]
    pub fn new(lifecycle: Arc<Lifecycle>) -> Self {
        Self {
            lifecycle,
            shared: None,
            files: None,
        }
    }

    /// Enables `ExecuteFileAction`; without it the RPC answers `UNAVAILABLE`.
    #[must_use]
    pub fn with_files(mut self, files: Arc<FileActions>) -> Self {
        self.files = Some(files);
        self
    }

    /// Enables the shared-file RPCs; without it they answer `UNAVAILABLE`.
    #[must_use]
    pub fn with_shared(mut self, shared: Arc<SharedFiles>) -> Self {
        self.shared = Some(shared);
        self
    }

    /// Authorizes a shared-file call: the peer must be the VM named in the request.
    fn shared_for<T>(
        &self,
        request: &Request<T>,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
    ) -> Result<(&Arc<SharedFiles>, Caller), Status> {
        check_vm_caller(&peer_spiffe_id(request)?, vm_id)?;
        for (name, id) in [
            ("user_id", user_id),
            ("vm_id", vm_id),
            ("agent_id", agent_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        let shared = self
            .shared
            .as_ref()
            .ok_or_else(|| Status::from(SharedError::Unavailable))?;
        let caller = Caller {
            user_id: user_id.to_string(),
            vm_id: vm_id.to_string(),
            agent_id: agent_id.to_string(),
        };
        Ok((shared, caller))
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

/// Refuses every workload except the Agent Worker, the only caller of `ExecuteComputerAction`.
pub fn check_executor(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == AGENT_WORKER_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the VM `vm_id` itself (`/vm/<vm_id>`).
pub fn check_vm_caller(peer: &SpiffeId, vm_id: &str) -> Result<(), Status> {
    match peer.workload().strip_prefix(VM_WORKLOAD_PREFIX) {
        Some(id) if !id.is_empty() && id == vm_id => Ok(()),
        _ => Err(Status::permission_denied("caller_not_allowed")),
    }
}

fn pb_file(f: &SharedFile) -> PbSharedFile {
    PbSharedFile {
        path: f.path.clone(),
        version: f.version,
        size_bytes: f.size_bytes,
        content_type: f.content_type.clone(),
        sha256: f.sha256.clone(),
        updated_by: f.updated_by.clone(),
        updated_at_micros: f.updated_at_micros,
    }
}

fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

pub(crate) fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN
        && s.chars().all(|c| ULID_ALPHABET.contains(c))
        && s.starts_with(|c: char| ('0'..='7').contains(&c))
}

/// Validates the `(user_id, agent_id)` of a request.
fn ids(user_id: &str, agent_id: &str) -> Result<(), Status> {
    if !is_ulid(user_id) || user_id == SYSTEM_USER_ID {
        return Err(Status::invalid_argument("user_id must be a ULID"));
    }
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id must be a ULID"));
    }
    Ok(())
}

fn settings_of(s: Settings) -> ComputerSettings {
    ComputerSettings {
        isolated: s.isolated,
        shared_enabled: s.shared_enabled,
        version: s.version,
    }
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
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.wake_detached(place.key).await?;
        Ok(Response::new(EnsureRunningResponse {
            eta_seconds: eta_seconds(&row),
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    async fn get_computer_settings(
        &self,
        request: Request<GetComputerSettingsRequest>,
    ) -> Result<Response<ComputerSettings>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let s = self.lifecycle.settings(&r.user_id, &r.agent_id).await?;
        Ok(Response::new(settings_of(s)))
    }

    async fn update_computer_settings(
        &self,
        request: Request<UpdateComputerSettingsRequest>,
    ) -> Result<Response<ComputerSettings>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        if r.expected_version < 0 {
            return Err(Status::invalid_argument(
                "expected_version must not be negative",
            ));
        }
        let change = Change {
            isolated: r.isolated,
            shared_enabled: r.shared_enabled,
            expected_version: r.expected_version,
        };
        let s = self
            .lifecycle
            .update_settings(&r.user_id, &r.agent_id, &change)
            .await?;
        Ok(Response::new(settings_of(s)))
    }

    async fn get_status(
        &self,
        request: Request<GetStatusRequest>,
    ) -> Result<Response<GetStatusResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.status(&place.key).await?;
        let shared_enabled = self.lifecycle.shared_access(&row, &r.agent_id).await?;
        let l = self.lifecycle.control.get(&r.user_id, &r.agent_id).await?;
        Ok(Response::new(GetStatusResponse {
            eta_seconds: eta_seconds(&row),
            restore_path: RestorePath::of(Some(row.state)).to_proto() as i32,
            shared_enabled,
            lock: lock_of(l.state) as i32,
            lock_version: l.version,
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
        ids(&first.user_id, &first.agent_id)?;
        let (user_id, agent_id) = (first.user_id, first.agent_id);
        let place = self.lifecycle.place(&user_id, &agent_id).await?;
        let stream = self.lifecycle.open_stream(&place.key, &agent_id).await?;
        let control = self.lifecycle.control.clone();
        control.viewer_opened(&user_id, &agent_id).await;
        Ok(Response::new(relay(
            stream, inbound, control, user_id, agent_id,
        )))
    }

    async fn get_control(
        &self,
        request: Request<GetControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let row = self.lifecycle.control.get(&r.user_id, &r.agent_id).await?;
        Ok(Response::new(control_response(&row)))
    }

    async fn acquire_control(
        &self,
        request: Request<AcquireControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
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
        ids(&r.user_id, &r.agent_id)?;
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
        ids(&r.user_id, &r.agent_id)?;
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
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.sleep(&place.key).await?;
        Ok(Response::new(SleepResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    async fn put_shared_file(
        &self,
        request: Request<PutSharedFileRequest>,
    ) -> Result<Response<PutSharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let up = shared
            .put(
                &caller,
                &r.path,
                &r.sha256,
                r.size_bytes,
                &r.content_type,
                r.expected_version,
            )
            .await?;
        Ok(Response::new(PutSharedFileResponse {
            upload_url: up.url,
            object_key: up.object_key,
            expires_at: up.expires_at,
        }))
    }

    async fn commit_shared_file(
        &self,
        request: Request<CommitSharedFileRequest>,
    ) -> Result<Response<SharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let file = shared
            .commit(
                &caller,
                &r.path,
                &r.sha256,
                r.size_bytes,
                &r.content_type,
                r.expected_version,
            )
            .await?;
        Ok(Response::new(SharedFileResponse {
            file: Some(pb_file(&file)),
        }))
    }

    async fn move_shared_file(
        &self,
        request: Request<MoveSharedFileRequest>,
    ) -> Result<Response<SharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let file = shared
            .rename(&caller, &r.from, &r.to, r.expected_version)
            .await?;
        Ok(Response::new(SharedFileResponse {
            file: Some(pb_file(&file)),
        }))
    }

    async fn delete_shared_file(
        &self,
        request: Request<DeleteSharedFileRequest>,
    ) -> Result<Response<DeleteSharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let file = shared.delete(&caller, &r.path, r.expected_version).await?;
        Ok(Response::new(DeleteSharedFileResponse {
            file: Some(pb_file(&file)),
        }))
    }

    async fn list_shared_changes(
        &self,
        request: Request<ListSharedChangesRequest>,
    ) -> Result<Response<ListSharedChangesResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let page = shared.changes(&caller, &r.cursor, r.limit).await?;
        Ok(Response::new(ListSharedChangesResponse {
            changes: page
                .files
                .iter()
                .map(|(c, url)| SharedFileChange {
                    file: Some(pb_file(&c.file)),
                    download_url: url.clone(),
                    deleted: c.deleted,
                })
                .collect(),
            next_cursor: page.next_cursor,
            expires_at: page.expires_at,
        }))
    }

    async fn execute_computer_action(
        &self,
        request: Request<ExecuteComputerActionRequest>,
    ) -> Result<Response<ExecuteComputerActionResponse>, Status> {
        check_executor(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        for (name, id) in [
            ("decision_id", &r.decision_id),
            ("request_id", &r.request_id),
            ("task_id", &r.task_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        let arguments = action_hash::canonical_arguments(&r.arguments)
            .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))?;
        let input = input_of(&r.tool_ref, &arguments)
            .ok_or_else(|| Status::invalid_argument("unsupported_action"))?;
        let action_hash = hash_of(
            &r.user_id,
            &r.agent_id,
            &r.task_id,
            &r.tool_ref,
            &r.destination,
            &r.credential_handle,
            &arguments,
        );
        let req = ActionRequest {
            decision_id: r.decision_id,
            request_id: r.request_id,
            task_id: r.task_id,
            user_id: r.user_id,
            agent_id: r.agent_id,
            tool_ref: r.tool_ref,
            action_hash,
        };
        let (result, already_executed) = match self.lifecycle.execute_action(&req, &input).await? {
            Outcome::Executed => (Vec::new(), false),
            Outcome::Replayed(summary) => (summary.into_bytes(), true),
        };
        Ok(Response::new(ExecuteComputerActionResponse {
            status: STATUS_EXECUTED.to_string(),
            result,
            already_executed,
        }))
    }

    async fn execute_file_action(
        &self,
        request: Request<ExecuteFileActionRequest>,
    ) -> Result<Response<ExecuteFileActionResponse>, Status> {
        check_executor(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        for (name, id) in [
            ("decision_id", &r.decision_id),
            ("request_id", &r.request_id),
            ("task_id", &r.task_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        let arguments = action_hash::canonical_arguments(&r.arguments)
            .map_err(|_| Status::invalid_argument("arguments_not_canonical_json"))?;
        let action = action_of(&r.tool_ref, &arguments)
            .ok_or_else(|| Status::invalid_argument("unsupported_action"))?;
        let files = self
            .files
            .as_ref()
            .ok_or_else(|| Status::unavailable("files_unavailable"))?;
        let action_hash = hash_of(
            &r.user_id,
            &r.agent_id,
            &r.task_id,
            &r.tool_ref,
            &r.destination,
            &r.credential_handle,
            &arguments,
        );
        let req = ActionRequest {
            decision_id: r.decision_id,
            request_id: r.request_id,
            task_id: r.task_id,
            user_id: r.user_id,
            agent_id: r.agent_id,
            tool_ref: r.tool_ref,
            action_hash,
        };
        let (result, already_executed) = match files.execute(&req, &action).await? {
            FileOutcome::Result(v) => (v.to_string().into_bytes(), false),
            FileOutcome::Replayed(summary) => (summary.into_bytes(), true),
        };
        Ok(Response::new(ExecuteFileActionResponse {
            status: STATUS_EXECUTED.to_string(),
            result,
            already_executed,
        }))
    }

    async fn reset(
        &self,
        request: Request<ResetRequest>,
    ) -> Result<Response<ResetResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.reset(&place.key).await?;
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
    fn only_the_named_vm_may_call_the_shared_file_rpcs() {
        let vm = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_vm_caller(&id(&format!("spiffe://magnet.local/vm/{vm}")), vm).is_ok());
        for uri in [
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAY".to_string(),
            "spiffe://magnet.local/platform-api".to_string(),
            "spiffe://magnet.local/agent-runtime".to_string(),
            format!("spiffe://magnet.local/agent/{vm}"),
            format!("spiffe://magnet.local/vm/{vm}/x"),
        ] {
            let err = check_vm_caller(&id(&uri), vm).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn only_the_agent_worker_may_execute_actions_and_it_may_do_nothing_else() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_executor(&id("spiffe://magnet.local/agent-worker")).is_ok());
        assert!(check_caller(&id("spiffe://magnet.local/agent-worker")).is_err());
        for uri in [
            "spiffe://magnet.local/platform-api",
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
            "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ] {
            let err = check_executor(&id(uri)).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
        }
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
    fn every_request_names_a_user_and_an_agent() {
        assert!(ids(USER, AGENT).is_ok());
        for bad in [
            ids(USER, ""),
            ids(USER, "nope"),
            ids("nope", AGENT),
            ids("", ""),
            ids(SYSTEM_USER_ID, AGENT),
        ] {
            assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
        }
    }
}
