//! The `Desktop` gRPC service. Only the Computer Runtime may call it.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::desktop_server::{Desktop, DesktopServer};
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, AgentInputResponse, CheckPackagesRequest, CheckPackagesResponse,
    EnsureDesktopRequest, EnsureDesktopResponse, FinishWorkspaceRequest, FinishWorkspaceResponse,
    GetProgramLogMarksRequest, GetProgramLogMarksResponse, GetVerifyRequest, GetVerifyResponse,
    ListAgentProgramsRequest, ListAgentProgramsResponse, MergeWorkspacesRequest,
    MergeWorkspacesResponse, PostRestoreRequest, PostRestoreResponse, PrepareWorkspaceRequest,
    PrepareWorkspaceResponse, ProgramStartResult, ReinstallLocalDebsRequest,
    ReinstallPackagesRequest, ReinstallPackagesResponse, ReseedEntropyRequest,
    ReseedEntropyResponse, SetClockRequest, SetClockResponse, SetControlRequest,
    SetControlResponse, StartAgentProgramsRequest, StartAgentProgramsResponse, StartVerifyRequest,
    StartVerifyResponse, StopAgentProgramsRequest, StopAgentProgramsResponse, StopDesktopRequest,
    StopDesktopResponse, StopVerifyRequest, StopVerifyResponse, StreamDesktopRequest,
    SyncFilesystemsRequest, SyncFilesystemsResponse,
};
use guard_proto::vmdaemon::v1::{
    ClearTaskScratchRequest, ClearTaskScratchResponse, ListInterfacesRequest,
    ListInterfacesResponse, RepoFactsRequest, RepoFactsResponse,
};
use tokio_stream::StreamExt;
use tonic::{Request, Response, Status, Streaming};

use crate::api_interfaces;
use crate::api_repo_facts;
use crate::api_scratch;
use crate::api_util::{authorize, exited_of, mark_of, status_of, sync_all, vm_kind};
use crate::api_verify;
use crate::api_workspace;
use crate::clock::{self, WakeHandle};
use crate::control::{self, StreamGrant};
use crate::desktop::{DesktopManager, DesktopRequest};
use crate::entropy;
use crate::host::{Host, SystemHost};
use crate::keys::{unix_now, TrustedKeys};
use crate::local_deb;
use crate::post_restore::{self, Targets};
use crate::reinstall;
use crate::relay::{self, RelayReset};
use crate::stream;
use crate::token::{self, Ledger};

pub use crate::api_util::check_caller;

/// Workload path of the Computer Runtime, the only permitted caller.
pub const COMPUTER_RUNTIME_WORKLOAD: &str = "/computer-runtime";
/// Env prefix for `VM_DAEMON_TLS_*` mTLS material.
pub const TLS_ENV_PREFIX: &str = "VM_DAEMON";
/// How long `SyncFilesystems` lets `sync` run before it answers `sync_timed_out`.
pub const SYNC_FILESYSTEMS_TIMEOUT: Duration = Duration::from_secs(10);

/// The `Desktop` service.
pub struct DesktopService {
    manager: Arc<DesktopManager>,
    keys: Arc<TrustedKeys>,
    ledger: Arc<Ledger>,
    /// The host whose clock `SetClock` sets and whose filesystems `SyncFilesystems` syncs, and the
    /// sync wake `SetClock` sends after a forward step.
    clock: (Arc<dyn Host>, WakeHandle),
    /// What `PostRestore` resets and checks besides the clock: the egress relay's connections and
    /// the daemon's own leaf certificate file.
    restore: (RelayReset, Option<PathBuf>),
}

impl DesktopService {
    /// Creates the service. `AgentInput` is authorized by action tokens verified against `keys`,
    /// each decision at most once per `ledger`.
    #[must_use]
    pub fn new(manager: Arc<DesktopManager>, keys: Arc<TrustedKeys>, ledger: Arc<Ledger>) -> Self {
        Self {
            manager,
            keys,
            ledger,
            clock: (Arc::new(SystemHost), clock::wake_handle()),
            restore: (relay::egress_reset(), post_restore::cert_path_from_env()),
        }
    }

    /// The service resetting `relay` and checking the leaf certificate at `cert` on
    /// `PostRestore`, instead of the process-wide egress relay and `VM_DAEMON_TLS_CERT`.
    #[must_use]
    pub fn with_restore(mut self, relay: RelayReset, cert: Option<PathBuf>) -> Self {
        self.restore = (relay, cert);
        self
    }

    /// The service setting `host`'s clock on `SetClock` and waking `wakes` after a forward step,
    /// instead of the system clock and the process-wide sync wake.
    #[must_use]
    pub fn with_clock(mut self, host: Arc<dyn Host>, wakes: WakeHandle) -> Self {
        self.clock = (host, wakes);
        self
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> DesktopServer<Self> {
        DesktopServer::new(self)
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
        let now = unix_now();
        let unattended = token::authorize(&self.keys.snapshot(now), &self.ledger, &r, now)?;
        let (out, installed_debs) = self
            .manager
            .agent_input_as(&r.agent_id, r.display, &r.kind, &r.args, unattended)
            .await
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(AgentInputResponse {
            result: out.result,
            content_type: out.content_type.into(),
            installed_debs,
        }))
    }

    // CheckPackages and ReinstallPackages take no Guard token: only the Computer Runtime may call
    // them, and it sends only names on the user's approved package list that the user accepted.
    async fn check_packages(
        &self,
        request: Request<CheckPackagesRequest>,
    ) -> Result<Response<CheckPackagesResponse>, Status> {
        authorize(&request)?;
        let packages = request.into_inner().packages;
        let out = reinstall::check(self.manager.installer(), &packages).await;
        Ok(Response::new(out.map_err(|e| status_of(&e))?))
    }

    async fn reinstall_packages(
        &self,
        request: Request<ReinstallPackagesRequest>,
    ) -> Result<Response<ReinstallPackagesResponse>, Status> {
        authorize(&request)?;
        let packages = request.into_inner().packages;
        let out = reinstall::reinstall(self.manager.installer(), &packages).await;
        Ok(Response::new(out.map_err(|e| status_of(&e))?))
    }

    async fn reinstall_local_debs(
        &self,
        request: Request<ReinstallLocalDebsRequest>,
    ) -> Result<Response<ReinstallPackagesResponse>, Status> {
        authorize(&request)?;
        let debs = request.into_inner().debs;
        let out = local_deb::reinstall(self.manager.installer(), &debs).await;
        Ok(Response::new(out.map_err(|e| status_of(&e))?))
    }

    // Takes no Guard token: the Computer Runtime starts this stop itself, for an agent that may no
    // longer exist, so none could be minted. Only the Computer Runtime may call it.
    async fn stop_agent_programs(
        &self,
        request: Request<StopAgentProgramsRequest>,
    ) -> Result<Response<StopAgentProgramsResponse>, Status> {
        authorize(&request)?;
        self.manager
            .stop_all_programs(&request.into_inner().agent_id)
            .await
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(StopAgentProgramsResponse {}))
    }

    // Takes no Guard token: the idle scan asks this about an agent with no action in hand. It only
    // reads, and only the Computer Runtime may call it.
    async fn list_agent_programs(
        &self,
        request: Request<ListAgentProgramsRequest>,
    ) -> Result<Response<ListAgentProgramsResponse>, Status> {
        authorize(&request)?;
        let agent_id = request.into_inner().agent_id;
        let running_names = self
            .manager
            .running_program_names(&agent_id)
            .await
            .map_err(|e| status_of(&e))?;
        let exited = self.manager.exited_programs(&agent_id).await;
        let exited = exited.map_err(|e| status_of(&e))?.into_iter();
        Ok(Response::new(ListAgentProgramsResponse {
            running: !running_names.is_empty(),
            running_names,
            exited: exited.map(exited_of).collect(),
        }))
    }

    // Takes no Guard token, like ListAgentPrograms: the idle scan asks about an agent's programs
    // with no action in hand. It reads file metadata (size, mtime) of the agent's own logs as the
    // agent's uid, never content, and only the Computer Runtime may call it.
    async fn get_program_log_marks(
        &self,
        request: Request<GetProgramLogMarksRequest>,
    ) -> Result<Response<GetProgramLogMarksResponse>, Status> {
        authorize(&request)?;
        let GetProgramLogMarksRequest { agent_id, names } = request.into_inner();
        let marks = self
            .manager
            .program_log_marks(&agent_id, &names)
            .await
            .map_err(|e| status_of(&e))?;
        Ok(Response::new(GetProgramLogMarksResponse {
            marks: marks.into_iter().map(mark_of).collect(),
        }))
    }

    // Takes no Guard token, like ListAgentPrograms: the runtime sets the clock on every wake.
    async fn set_clock(
        &self,
        request: Request<SetClockRequest>,
    ) -> Result<Response<SetClockResponse>, Status> {
        clock::set_clock_rpc(&request, self.clock.0.as_ref(), &self.clock.1)
    }

    // Takes no Guard token, like SetClock: the runtime sends it once a restored guest answers.
    async fn post_restore(
        &self,
        request: Request<PostRestoreRequest>,
    ) -> Result<Response<PostRestoreResponse>, Status> {
        let targets = Targets {
            host: self.clock.0.as_ref(),
            wakes: &self.clock.1,
            relay: &self.restore.0,
            cert: self.restore.1.as_deref(),
        };
        post_restore::post_restore_rpc(&request, targets)
    }

    // Takes no Guard token, like SetClock: the runtime sends it once a restored guest answers.
    async fn reseed_entropy(
        &self,
        request: Request<ReseedEntropyRequest>,
    ) -> Result<Response<ReseedEntropyResponse>, Status> {
        entropy::reseed_entropy_rpc(&request, self.clock.0.as_ref())
    }

    // Takes no Guard token, like SetClock: the runtime asks before every pause and reset.
    async fn sync_filesystems(
        &self,
        request: Request<SyncFilesystemsRequest>,
    ) -> Result<Response<SyncFilesystemsResponse>, Status> {
        authorize(&request)?;
        sync_all(self.clock.0.as_ref()).await?;
        Ok(Response::new(SyncFilesystemsResponse {}))
    }

    // Takes no Guard token, like StopAgentPrograms: the runtime starts again, after a cold boot,
    // programs an agent started before it, and no agent asks now. Only the Computer Runtime may.
    async fn start_agent_programs(
        &self,
        request: Request<StartAgentProgramsRequest>,
    ) -> Result<Response<StartAgentProgramsResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        let programs: Vec<Vec<String>> = r.programs.into_iter().map(|p| p.args).collect();
        let started = self.manager.start_agent_programs(&r.agent_id, &programs);
        let results = started.await.map_err(|e| status_of(&e))?;
        let results = results
            .into_iter()
            .map(|(name, started)| ProgramStartResult {
                name,
                ok: started.is_ok(),
                error: started.err().unwrap_or_default(),
            });
        Ok(Response::new(StartAgentProgramsResponse {
            results: results.collect(),
        }))
    }

    // Takes no Guard token: the runtime makes the workspace of a sub-agent it starts itself.
    async fn prepare_workspace(
        &self,
        request: Request<PrepareWorkspaceRequest>,
    ) -> Result<Response<PrepareWorkspaceResponse>, Status> {
        authorize(&request)?;
        api_workspace::prepare_workspace(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like PrepareWorkspace. Only the Computer Runtime may call it.
    async fn finish_workspace(
        &self,
        request: Request<FinishWorkspaceRequest>,
    ) -> Result<Response<FinishWorkspaceResponse>, Status> {
        authorize(&request)?;
        api_workspace::finish_workspace(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like PrepareWorkspace. Only the Computer Runtime may call it.
    async fn merge_workspaces(
        &self,
        request: Request<MergeWorkspacesRequest>,
    ) -> Result<Response<MergeWorkspacesResponse>, Status> {
        authorize(&request)?;
        api_workspace::merge_workspaces(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token: the runtime starts a verify run itself. Only the Computer Runtime may.
    async fn start_verify(
        &self,
        request: Request<StartVerifyRequest>,
    ) -> Result<Response<StartVerifyResponse>, Status> {
        authorize(&request)?;
        api_verify::start_verify(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like StartVerify. Only the Computer Runtime may call it.
    async fn get_verify(
        &self,
        request: Request<GetVerifyRequest>,
    ) -> Result<Response<GetVerifyResponse>, Status> {
        authorize(&request)?;
        api_verify::get_verify(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like StartVerify. Only the Computer Runtime may call it.
    async fn stop_verify(
        &self,
        request: Request<StopVerifyRequest>,
    ) -> Result<Response<StopVerifyResponse>, Status> {
        authorize(&request)?;
        api_verify::stop_verify(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like StartVerify. Only the Computer Runtime may call it.
    async fn start_checked_verify(
        &self,
        request: Request<StartVerifyRequest>,
    ) -> Result<Response<StartVerifyResponse>, Status> {
        authorize(&request)?;
        api_verify::start_checked_verify(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like StartVerify. Only the Computer Runtime may call it.
    async fn repo_facts(
        &self,
        request: Request<RepoFactsRequest>,
    ) -> Result<Response<RepoFactsResponse>, Status> {
        authorize(&request)?;
        api_repo_facts::repo_facts(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token, like PrepareWorkspace: the Computer Runtime clears a task's scratch
    // folder once the task ended, with no action in hand. Only the Computer Runtime may call it.
    async fn clear_task_scratch(
        &self,
        request: Request<ClearTaskScratchRequest>,
    ) -> Result<Response<ClearTaskScratchResponse>, Status> {
        authorize(&request)?;
        api_scratch::clear_task_scratch(&self.manager, request.into_inner()).await
    }

    // Takes no Guard token: the real-boot test asks a guest which network interfaces it has, with
    // no action in hand. It lists the names under /sys/class/net, nothing else, and only the
    // Computer Runtime may call it.
    async fn list_interfaces(
        &self,
        request: Request<ListInterfacesRequest>,
    ) -> Result<Response<ListInterfacesResponse>, Status> {
        authorize(&request)?;
        api_interfaces::list_interfaces(api_interfaces::SYS_CLASS_NET).await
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
        // The viewer's input reaches the desktop only while the user holds the agent's lock and
        // this stream holds a valid control token for the agent.
        let (manager, agent_id) = (self.manager.clone(), first.agent_id.clone());
        let grant = Arc::new(StreamGrant::new(&agent_id));
        let inbound = tokio_stream::once(Ok(first)).chain(inbound);
        let inbound = control::accepting(inbound, grant.clone(), self.keys.clone());
        let allow_input =
            move || manager.is_held_by_user(&agent_id).unwrap_or(false) && grant.allows(unix_now());
        Ok(Response::new(stream::relay(io, inbound, allow_input)))
    }
}

#[cfg(test)]
#[path = "api_list_programs_tests.rs"]
mod list_programs_tests;

#[cfg(test)]
#[path = "api_start_programs_tests.rs"]
mod start_programs_tests;

#[cfg(test)]
#[path = "api_tests.rs"]
mod tests;
