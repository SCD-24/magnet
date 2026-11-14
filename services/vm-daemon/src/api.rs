//! The `Desktop` gRPC service. Only the Computer Runtime may call it.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::sync::Arc;
use std::time::Duration;

use guard_proto::computer::v1::VmKind as PbKind;
use guard_proto::vmdaemon::v1::desktop_server::{Desktop, DesktopServer};
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, AgentInputResponse, CheckPackagesRequest, CheckPackagesResponse,
    EnsureDesktopRequest, EnsureDesktopResponse, ExitedProgram, FlushSharedRequest,
    FlushSharedResponse, ListAgentProgramsRequest, ListAgentProgramsResponse, ProgramStartResult,
    ReinstallLocalDebsRequest, ReinstallPackagesRequest, ReinstallPackagesResponse,
    SetClockRequest, SetClockResponse, SetControlRequest, SetControlResponse,
    StartAgentProgramsRequest, StartAgentProgramsResponse, StopAgentProgramsRequest,
    StopAgentProgramsResponse, StopDesktopRequest, StopDesktopResponse, StreamDesktopRequest,
    SyncFilesystemsRequest, SyncFilesystemsResponse,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tokio_stream::StreamExt;
use tonic::{Request, Response, Status, Streaming};

use crate::api_flush;
use crate::clock::{self, WakeHandle};
use crate::control::{self, StreamGrant};
use crate::desktop::{DesktopManager, DesktopRequest, ProgramExit};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, SystemHost};
use crate::keys::{unix_now, TrustedKeys};
use crate::local_deb;
use crate::reinstall;
use crate::shared::VmKind;
use crate::stream;
use crate::sync::FlushHandle;
use crate::token::{self, Ledger};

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
    /// The `/shared` sync `FlushShared` flushes; `None` while the sync is off.
    sync: Option<FlushHandle>,
    /// The host whose clock `SetClock` sets and whose filesystems `SyncFilesystems` syncs, and the
    /// sync wake `SetClock` sends after a forward step.
    clock: (Arc<dyn Host>, WakeHandle),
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
            sync: None,
            clock: (Arc::new(SystemHost), clock::wake_handle()),
        }
    }

    /// The service setting `host`'s clock on `SetClock` and waking `wakes` after a forward step,
    /// instead of the system clock and the process-wide sync wake.
    #[must_use]
    pub fn with_clock(mut self, host: Arc<dyn Host>, wakes: WakeHandle) -> Self {
        self.clock = (host, wakes);
        self
    }

    /// The service flushing `sync` on `FlushShared`; `None` answers that the sync is off.
    #[must_use]
    pub fn with_sync(mut self, sync: Option<FlushHandle>) -> Self {
        self.sync = sync;
        self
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
    } else if matches!(e, DesktopError::DisplayMismatch) {
        Status::failed_precondition("display_mismatch")
    } else if matches!(e, DesktopError::InstallRunning) {
        Status::failed_precondition("install_already_running")
    } else {
        tracing::error!(error = %e, "desktop provisioning failed");
        Status::internal("desktop_failed")
    }
}

/// Runs `sync` on `host` within [`SYNC_FILESYSTEMS_TIMEOUT`]: `sync_timed_out` past it,
/// `sync_failed` when it cannot run or exits non-zero.
async fn sync_all(host: &dyn Host) -> Result<(), Status> {
    let cmd = Cmd::new("sync", std::iter::empty::<&str>());
    let failed = match tokio::time::timeout(SYNC_FILESYSTEMS_TIMEOUT, host.run(&cmd)).await {
        Ok(Ok(out)) if out.ok() => return Ok(()),
        Ok(Ok(out)) => format!("exit status {}", out.status),
        Ok(Err(e)) => e.to_string(),
        Err(_) => {
            let timeout_s = SYNC_FILESYSTEMS_TIMEOUT.as_secs();
            tracing::warn!(timeout_s, "guest filesystem sync timed out");
            return Err(Status::deadline_exceeded("sync_timed_out"));
        }
    };
    tracing::warn!(error = %failed, "guest filesystem sync failed");
    Err(Status::internal("sync_failed"))
}

fn exited_of(exit: ProgramExit) -> ExitedProgram {
    ExitedProgram {
        name: exit.name,
        exit_status: exit.exit_status,
        result: exit.result,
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
        let now = unix_now();
        token::authorize(&self.keys.snapshot(now), &self.ledger, &r, now)?;
        let (out, installed_debs) = self
            .manager
            .agent_input_with_debs(&r.agent_id, r.display, &r.kind, &r.args)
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

    // Takes no Guard token, like ListAgentPrograms: the runtime asks before a planned replacement.
    async fn flush_shared(
        &self,
        request: Request<FlushSharedRequest>,
    ) -> Result<Response<FlushSharedResponse>, Status> {
        api_flush::flush_shared(&request, self.sync.as_ref()).await
    }

    // Takes no Guard token, like FlushShared: the runtime sets the clock on every wake.
    async fn set_clock(
        &self,
        request: Request<SetClockRequest>,
    ) -> Result<Response<SetClockResponse>, Status> {
        clock::set_clock_rpc(&request, self.clock.0.as_ref(), &self.clock.1)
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

    mod agent_input {
        use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
        use exec_token::{
            mint_action, mint_key_set, ActionClaims, KeySetClaims, SigningKey,
            AUDIENCE_AGENT_COMPUTER, AUDIENCE_KEY_SET,
        };
        use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
        use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
        use tokio_stream::wrappers::TcpListenerStream;
        use tonic::transport::{Channel, Endpoint, Server};

        use super::*;
        use crate::desktop::DesktopConfig;
        use crate::desktop_ready::fake::FakeProbe;
        use crate::host::{FakeHost, LimitedReply};
        use crate::keys_tests::{cfg, published, root};

        const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
        const TOOL: &str = "computer@1:click";

        fn trusted(guard: &SigningKey, now: u64) -> Arc<TrustedKeys> {
            let root = root();
            let keys = Arc::new(TrustedKeys::new(Some(root.public_key_bytes())));
            let claims = KeySetClaims {
                iss: "policy-guard".into(),
                aud: AUDIENCE_KEY_SET.into(),
                iat: now,
                exp: now + 600,
                keys: vec![published(guard, now + 3600)],
            };
            keys.accept(&mint_key_set(&root, &claims).unwrap(), now)
                .unwrap();
            keys
        }

        fn token(guard: &SigningKey, now: u64) -> String {
            token_for(guard, now, TOOL, &serde_json::json!({ "button": "1" }))
        }

        fn token_for(
            guard: &SigningKey,
            now: u64,
            tool: &str,
            arguments: &serde_json::Value,
        ) -> String {
            let input = HashInput {
                user_id: "user",
                agent_id: AGENT,
                task_id: "task",
                kind: KIND_TOOL_CALL,
                tool_ref: tool,
                destination: "desktop",
                credential_handle: "",
            };
            let claims = ActionClaims {
                jti: "j1".into(),
                iss: "policy-guard".into(),
                aud: AUDIENCE_AGENT_COMPUTER.into(),
                sub: AGENT.into(),
                uid: "user".into(),
                tid: "task".into(),
                rid: "req".into(),
                did: "dec".into(),
                tool: tool.into(),
                ah: hex::encode(action_hash_value(&input, arguments)),
                iat: now,
                exp: now + 120,
            };
            mint_action(guard, &claims).unwrap()
        }

        fn request(token: String) -> AgentInputRequest {
            AgentInputRequest {
                agent_id: AGENT.into(),
                display: 3,
                kind: "click".into(),
                args: vec!["1".into()],
                execution_token: token,
                tool_ref: TOOL.into(),
                arguments: br#"{"button":"1"}"#.to_vec(),
                destination: "desktop".into(),
                credential_handle: String::new(),
            }
        }

        async fn serve(ca: &TestCa, host: &Arc<FakeHost>, keys: Arc<TrustedKeys>) -> u16 {
            let home = tempfile::tempdir().unwrap();
            let config = DesktopConfig {
                home_root: home.path().to_str().unwrap().into(),
                ..DesktopConfig::default()
            };
            let manager = Arc::new(DesktopManager::with_probe(
                host.clone(),
                config,
                FakeProbe::ready_after(0),
            ));
            let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = Server::builder()
                .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
                .unwrap()
                .add_service(service.into_server())
                .serve_with_incoming(TcpListenerStream::new(listener));
            // The temp home goes with the server task when the test's runtime shuts down.
            tokio::spawn(async move {
                let _home = home;
                server.await
            });
            port
        }

        fn client(ca: &TestCa, port: u16) -> DesktopClient<Channel> {
            let uri = "spiffe://magnet.local/computer-runtime";
            let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
                .unwrap()
                .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
                .unwrap()
                .connect_lazy();
            DesktopClient::new(channel)
        }

        /// Starts `AGENT`'s desktop on display 3; returns the number of host lines so far.
        async fn ensure(c: &mut DesktopClient<Channel>, host: &FakeHost) -> usize {
            host.reply("id -u", 0, "20001\n");
            host.reply("systemctl is-active", 3, "");
            c.ensure_desktop(EnsureDesktopRequest {
                agent_id: AGENT.into(),
                kind: PbKind::Shared as i32,
                shared_enabled: false,
                display: 3,
            })
            .await
            .unwrap();
            host.lines().len()
        }

        async fn refusal(c: &mut DesktopClient<Channel>, r: AgentInputRequest) -> String {
            let status = c.agent_input(r).await.unwrap_err();
            assert_eq!(status.code(), tonic::Code::FailedPrecondition);
            status.message().to_string()
        }

        #[tokio::test(start_paused = true)]
        async fn input_reaches_the_host_only_with_a_valid_unused_token() {
            let (ca, host, guard) = (
                TestCa::new(),
                Arc::new(FakeHost::new()),
                SigningKey::generate("g1"),
            );
            let now = unix_now();
            let port = serve(&ca, &host, trusted(&guard, now)).await;
            let mut c = client(&ca, port);
            let before = ensure(&mut c, &host).await;
            assert_eq!(
                refusal(&mut c, request(String::new())).await,
                "token_missing"
            );
            let mut wrong = request(token(&guard, now));
            wrong.args = vec!["3".into()];
            assert_eq!(refusal(&mut c, wrong).await, "token_mismatch");
            assert_eq!(host.lines().len(), before);
            let out = c.agent_input(request(token(&guard, now))).await.unwrap();
            assert_eq!(out.into_inner().content_type, "application/json");
            let ran = host.lines();
            let click = |l: &&String| l.ends_with(" xdotool click 1");
            assert_eq!(ran[before..].iter().filter(click).count(), 1);
            let again = request(token(&guard, now));
            assert_eq!(refusal(&mut c, again).await, "token_replayed");
            assert_eq!(host.lines(), ran, "a replay reaches the host zero times");
        }

        #[tokio::test]
        async fn a_screenshot_returns_its_png_and_content_type() {
            let (ca, host, guard) = (
                TestCa::new(),
                Arc::new(FakeHost::new()),
                SigningKey::generate("g1"),
            );
            let now = unix_now();
            let port = serve(&ca, &host, trusted(&guard, now)).await;
            let mut c = client(&ca, port);
            ensure(&mut c, &host).await;
            let png = b"\x89PNG\r\n\x1a\nimage".to_vec();
            let reply = LimitedReply {
                stdout: png.clone(),
                ..LimitedReply::default()
            };
            host.reply_limited("runuser", reply);
            let tool = "computer@1:screenshot";
            let r = AgentInputRequest {
                kind: "screenshot".into(),
                args: vec![],
                execution_token: token_for(&guard, now, tool, &serde_json::json!({})),
                tool_ref: tool.into(),
                arguments: b"{}".to_vec(),
                ..request(String::new())
            };
            let out = c.agent_input(r).await.unwrap().into_inner();
            assert_eq!(out.result, png);
            assert_eq!(out.content_type, "image/png");
        }

        #[tokio::test]
        async fn input_naming_another_display_is_refused_display_mismatch() {
            let (ca, host, guard) = (
                TestCa::new(),
                Arc::new(FakeHost::new()),
                SigningKey::generate("g1"),
            );
            let now = unix_now();
            let port = serve(&ca, &host, trusted(&guard, now)).await;
            let mut c = client(&ca, port);
            let before = ensure(&mut c, &host).await;
            let mut other = request(token(&guard, now));
            other.display = 4;
            assert_eq!(refusal(&mut c, other).await, "display_mismatch");
            assert_eq!(host.lines().len(), before);
        }

        #[tokio::test]
        async fn without_trusted_keys_no_input_reaches_the_host() {
            let (ca, host, guard) = (
                TestCa::new(),
                Arc::new(FakeHost::new()),
                SigningKey::generate("g1"),
            );
            let port = serve(&ca, &host, Arc::new(TrustedKeys::new(None))).await;
            let mut c = client(&ca, port);
            let r = request(token(&guard, unix_now()));
            assert_eq!(refusal(&mut c, r).await, "token_invalid");
            assert_eq!(host.lines(), Vec::<String>::new());
        }
    }

    mod sync_filesystems {
        use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
        use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
        use tokio_stream::wrappers::TcpListenerStream;
        use tonic::transport::{Channel, Endpoint, Server};

        use super::*;
        use crate::desktop::DesktopConfig;
        use crate::host::FakeHost;
        use crate::keys_tests::cfg;

        /// Serves a `Desktop` service running its commands on `host`; returns a client of `uri`.
        async fn client(host: &Arc<FakeHost>, uri: &str) -> DesktopClient<Channel> {
            let ca = TestCa::new();
            let manager = Arc::new(DesktopManager::new(host.clone(), DesktopConfig::default()));
            let keys = Arc::new(TrustedKeys::new(None));
            let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()))
                .with_clock(host.clone(), clock::wake_handle());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = Server::builder()
                .tls_config(cfg(&ca, "spiffe://magnet.local/vm-daemon").server_tls())
                .unwrap()
                .add_service(service.into_server())
                .serve_with_incoming(TcpListenerStream::new(listener));
            tokio::spawn(server);
            let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
                .unwrap()
                .tls_config(cfg(&ca, uri).client_tls(TEST_DNS_NAME))
                .unwrap()
                .connect_lazy();
            DesktopClient::new(channel)
        }

        #[tokio::test]
        async fn a_caller_other_than_the_runtime_is_refused_and_nothing_is_synced() {
            let host = Arc::new(FakeHost::new());
            let mut c = client(&host, "spiffe://magnet.local/platform-api").await;
            let status = c
                .sync_filesystems(SyncFilesystemsRequest {})
                .await
                .unwrap_err();
            assert_eq!(status.code(), tonic::Code::PermissionDenied);
            assert_eq!(host.lines(), Vec::<String>::new());
        }

        #[tokio::test]
        async fn the_runtime_gets_every_filesystem_synced() {
            let host = Arc::new(FakeHost::new());
            let mut c = client(&host, "spiffe://magnet.local/computer-runtime").await;
            c.sync_filesystems(SyncFilesystemsRequest {}).await.unwrap();
            assert_eq!(host.lines(), vec!["sync".to_string()]);
        }

        #[tokio::test]
        async fn a_failing_sync_answers_sync_failed() {
            let host = Arc::new(FakeHost::new());
            host.reply("sync", 1, "");
            let mut c = client(&host, "spiffe://magnet.local/computer-runtime").await;
            let status = c
                .sync_filesystems(SyncFilesystemsRequest {})
                .await
                .unwrap_err();
            assert_eq!(status.code(), tonic::Code::Internal);
            assert_eq!(status.message(), "sync_failed");
        }
    }
}
