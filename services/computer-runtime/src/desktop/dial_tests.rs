//! Tests of `dial.rs`: the vsock dialer against a stand-in muxer bridging to a local mTLS
//! daemon, and the URL dialer's template.

use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};

use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use guard_proto::guard::v1::KeySet;
use guard_proto::vmdaemon::v1::desktop_server::{Desktop, DesktopServer};
use guard_proto::vmdaemon::v1::{self as pb, AgentInputRequest, AgentInputResponse};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use token_verify::keys::{KeyPublisher, KeyState};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::sync::oneshot;
use tokio::task::{JoinHandle, JoinSet};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::Server;
use tonic::{Code, Request, Response, Status, Streaming};

use super::*;
use crate::desktop::{
    AgentInput, ClockOutcome, DesktopDriver, GrpcDesktopDriver, PostRestoreOutcome,
};
use crate::driver::firecracker::config::tests::{base_env, parse};
use crate::driver::firecracker::config::FirecrackerConfig;
use crate::driver::firecracker::layout::VmLayout;
use crate::driver::firecracker::transport::VsockDialer;
use crate::machine::VmKind;

/// The VM under test.
const VM_ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// The runtime's own identity.
const RUNTIME_URI: &str = "spiffe://magnet.local/computer-runtime";
/// The daemon's identity.
const DAEMON_URI: &str = "spiffe://magnet.local/vm-daemon";
/// The only workload the stub daemon lets publish keys; the runtime is not it.
const GUARD_WORKLOAD: &str = "/policy-guard";
/// A server name no test certificate carries.
const OTHER_NAME: &str = "not-the-daemon";
/// How the dialer's error starts when the TLS handshake with the daemon fails (tonic's
/// transport error; any cause `dial.rs` appends follows it).
const TRANSPORT_REFUSED: &str = "driver error: vm-daemon: transport error";
/// What the stand-in muxer answers to `CONNECT`.
const OK_REPLY: &[u8] = b"OK 1\n";

fn mtls(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

fn vm() -> VmSpec {
    VmSpec {
        id: VM_ID.to_string(),
        user_id: "user".to_string(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: "base-1".to_string(),
        size: None,
        fresh_root: false,
    }
}

/// A Firecracker configuration whose state dir is `state_dir`.
fn fc_config(state_dir: &Path) -> FirecrackerConfig {
    let mut env = base_env();
    env.insert(
        "FIRECRACKER_STATE_DIR",
        state_dir.to_str().unwrap().to_string(),
    );
    parse(&env).unwrap()
}

/// The stub daemon's `Desktop`: records each `AgentInput`, answering [`OBSERVED`], and each
/// workspace and verify request, answering from `work`; no more.
#[derive(Clone, Default)]
struct StubDesktop {
    inputs: Arc<Mutex<Vec<AgentInputRequest>>>,
    work: Arc<Mutex<StubWork>>,
}

/// One workspace or verify request the stub daemon got.
#[derive(Debug, Clone, PartialEq)]
enum WorkRequest {
    Prepare(pb::PrepareWorkspaceRequest),
    Finish(pb::FinishWorkspaceRequest),
    Merge(pb::MergeWorkspacesRequest),
    Start(pb::StartVerifyRequest),
    Get(pb::GetVerifyRequest),
    Stop(pb::StopVerifyRequest),
    StartChecked(pb::StartVerifyRequest),
    RepoFacts(pb::RepoFactsRequest),
    ClearScratch(pb::ClearTaskScratchRequest),
}

/// How the stub daemon answers workspace and verify calls, and what it got.
#[derive(Default)]
struct StubWork {
    prepared: pb::PrepareWorkspaceResponse,
    finished: pb::FinishWorkspaceResponse,
    /// What a merge answers; unimplemented while unset.
    merged: Option<pb::MergeWorkspacesResponse>,
    started: pb::StartVerifyResponse,
    status: pb::GetVerifyResponse,
    facts: pb::RepoFactsResponse,
    cleared: pb::ClearTaskScratchResponse,
    /// Refuses every call with this code and message, while set.
    refusal: Option<(Code, String)>,
    /// Never answers, while set.
    stall: bool,
    requests: Vec<WorkRequest>,
}

impl StubDesktop {
    /// Records `request`, then stalls, refuses, or answers what `pick` takes from `work`.
    async fn work<T>(
        &self,
        request: WorkRequest,
        pick: impl FnOnce(&StubWork) -> T,
    ) -> Result<Response<T>, Status> {
        let (stall, answer) = {
            let mut work = self.work.lock().unwrap();
            work.requests.push(request);
            let answer = match &work.refusal {
                Some((code, message)) => Err(Status::new(*code, message.clone())),
                None => Ok(Response::new(pick(&work))),
            };
            (work.stall, answer)
        };
        if stall {
            std::future::pending::<()>().await;
        }
        answer
    }
}

/// What the stub daemon answers every input: an observation.
const OBSERVED: &[u8] = br#"{"changed":true,"focused":{"role":"entry","name":"Qty"}}"#;
/// The media type of [`OBSERVED`].
const OBSERVED_TYPE: &str = "application/json";

#[async_trait::async_trait]
impl Desktop for StubDesktop {
    type StreamDesktopStream = tokio_stream::Empty<Result<pb::StreamDesktopResponse, Status>>;

    async fn start_checked_verify(
        &self,
        request: Request<pb::StartVerifyRequest>,
    ) -> Result<Response<pb::StartVerifyResponse>, Status> {
        self.checked_start(request).await
    }

    async fn repo_facts(
        &self,
        request: Request<pb::RepoFactsRequest>,
    ) -> Result<Response<pb::RepoFactsResponse>, Status> {
        self.facts_of(request).await
    }

    async fn agent_input(
        &self,
        request: Request<AgentInputRequest>,
    ) -> Result<Response<AgentInputResponse>, Status> {
        self.inputs.lock().unwrap().push(request.into_inner());
        Ok(Response::new(AgentInputResponse {
            result: OBSERVED.to_vec(),
            content_type: OBSERVED_TYPE.into(),
            ..AgentInputResponse::default()
        }))
    }
    async fn ensure_desktop(
        &self,
        _: Request<pb::EnsureDesktopRequest>,
    ) -> Result<Response<pb::EnsureDesktopResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn stop_desktop(
        &self,
        _: Request<pb::StopDesktopRequest>,
    ) -> Result<Response<pb::StopDesktopResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn stream_desktop(
        &self,
        _: Request<Streaming<pb::StreamDesktopRequest>>,
    ) -> Result<Response<Self::StreamDesktopStream>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn set_control(
        &self,
        _: Request<pb::SetControlRequest>,
    ) -> Result<Response<pb::SetControlResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn check_packages(
        &self,
        _: Request<pb::CheckPackagesRequest>,
    ) -> Result<Response<pb::CheckPackagesResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn reinstall_packages(
        &self,
        _: Request<pb::ReinstallPackagesRequest>,
    ) -> Result<Response<pb::ReinstallPackagesResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn reinstall_local_debs(
        &self,
        _: Request<pb::ReinstallLocalDebsRequest>,
    ) -> Result<Response<pb::ReinstallPackagesResponse>, Status> {
        Err(Status::unimplemented("reinstall_local_debs"))
    }
    async fn stop_agent_programs(
        &self,
        _: Request<pb::StopAgentProgramsRequest>,
    ) -> Result<Response<pb::StopAgentProgramsResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn list_agent_programs(
        &self,
        _: Request<pb::ListAgentProgramsRequest>,
    ) -> Result<Response<pb::ListAgentProgramsResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn get_program_log_marks(
        &self,
        _: Request<pb::GetProgramLogMarksRequest>,
    ) -> Result<Response<pb::GetProgramLogMarksResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn set_clock(
        &self,
        _: Request<pb::SetClockRequest>,
    ) -> Result<Response<pb::SetClockResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn post_restore(
        &self,
        _: Request<pb::PostRestoreRequest>,
    ) -> Result<Response<pb::PostRestoreResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn reseed_entropy(
        &self,
        _: Request<pb::ReseedEntropyRequest>,
    ) -> Result<Response<pb::ReseedEntropyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn start_agent_programs(
        &self,
        _: Request<pb::StartAgentProgramsRequest>,
    ) -> Result<Response<pb::StartAgentProgramsResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn sync_filesystems(
        &self,
        _: Request<pb::SyncFilesystemsRequest>,
    ) -> Result<Response<pb::SyncFilesystemsResponse>, Status> {
        Ok(Response::new(pb::SyncFilesystemsResponse {}))
    }
    async fn prepare_workspace(
        &self,
        request: Request<pb::PrepareWorkspaceRequest>,
    ) -> Result<Response<pb::PrepareWorkspaceResponse>, Status> {
        let request = WorkRequest::Prepare(request.into_inner());
        self.work(request, |w| w.prepared.clone()).await
    }
    async fn finish_workspace(
        &self,
        request: Request<pb::FinishWorkspaceRequest>,
    ) -> Result<Response<pb::FinishWorkspaceResponse>, Status> {
        let request = WorkRequest::Finish(request.into_inner());
        self.work(request, |w| w.finished.clone()).await
    }
    async fn merge_workspaces(
        &self,
        request: Request<pb::MergeWorkspacesRequest>,
    ) -> Result<Response<pb::MergeWorkspacesResponse>, Status> {
        let request = WorkRequest::Merge(request.into_inner());
        let merged = self.work(request, |w| w.merged.clone()).await?;
        let unimplemented = || Status::unimplemented("merge_workspaces");
        merged
            .into_inner()
            .map(Response::new)
            .ok_or_else(unimplemented)
    }
    async fn start_verify(
        &self,
        request: Request<pb::StartVerifyRequest>,
    ) -> Result<Response<pb::StartVerifyResponse>, Status> {
        let request = WorkRequest::Start(request.into_inner());
        self.work(request, |w| w.started).await
    }
    async fn get_verify(
        &self,
        request: Request<pb::GetVerifyRequest>,
    ) -> Result<Response<pb::GetVerifyResponse>, Status> {
        let request = WorkRequest::Get(request.into_inner());
        self.work(request, |w| w.status.clone()).await
    }
    async fn stop_verify(
        &self,
        request: Request<pb::StopVerifyRequest>,
    ) -> Result<Response<pb::StopVerifyResponse>, Status> {
        let request = WorkRequest::Stop(request.into_inner());
        self.work(request, |_| pb::StopVerifyResponse {}).await
    }
    async fn clear_task_scratch(
        &self,
        request: Request<pb::ClearTaskScratchRequest>,
    ) -> Result<Response<pb::ClearTaskScratchResponse>, Status> {
        let request = WorkRequest::ClearScratch(request.into_inner());
        self.work(request, |w| w.cleared).await
    }
    async fn list_interfaces(
        &self,
        _: Request<pb::ListInterfacesRequest>,
    ) -> Result<Response<pb::ListInterfacesResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
}

/// The stub daemon: `KeyDistribution` over mTLS, answering the runtime `PERMISSION_DENIED`
/// (a handled call, so it proves the request arrived with the client certificate); `desktop`.
async fn serve_daemon(
    ca: &TestCa,
    desktop: StubDesktop,
) -> (SocketAddr, oneshot::Sender<()>, JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let server = Server::builder()
        .tls_config(mtls(ca, DAEMON_URI).server_tls())
        .unwrap()
        .add_service(KeyDistributionServer::new(KeyPublisher::new(
            Arc::new(KeyState::new()),
            GUARD_WORKLOAD,
        )))
        .add_service(DesktopServer::new(desktop))
        .serve_with_incoming_shutdown(TcpListenerStream::new(listener), async {
            let _ = stopped.await;
        });
    let handle = tokio::spawn(async move {
        server.await.unwrap();
    });
    (addr, stop, handle)
}

/// A stand-in for Firecracker's vsock muxer at `uds` that bridges each accepted connection to
/// the TCP listener at `target` after answering its `CONNECT` line. Records the lines. The
/// first `refused` connections are closed unanswered, as while the guest daemon is not up.
fn bridge_mux(
    uds: &Path,
    target: SocketAddr,
    refused: usize,
) -> (JoinHandle<()>, Arc<Mutex<Vec<String>>>) {
    let listener = UnixListener::bind(uds).unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        for _ in 0..refused {
            drop(listener.accept().await.unwrap());
        }
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            conns.spawn(bridge(stream, log.clone(), target));
        }
    });
    (task, seen)
}

async fn bridge(mut stream: UnixStream, log: Arc<Mutex<Vec<String>>>, target: SocketAddr) {
    let mut line = Vec::new();
    while !line.ends_with(b"\n") {
        match stream.read_u8().await {
            Ok(b) => line.push(b),
            Err(_) => return,
        }
    }
    log.lock()
        .unwrap()
        .push(String::from_utf8_lossy(&line).into_owned());
    if stream.write_all(OK_REPLY).await.is_err() {
        return;
    }
    let Ok(mut tcp) = TcpStream::connect(target).await else {
        return;
    };
    let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
}

/// The daemon, a muxer bridging to it, and the Firecracker config whose layout names the
/// muxer's socket.
struct Rig {
    cfg: FirecrackerConfig,
    ca: TestCa,
    stop: oneshot::Sender<()>,
    server: JoinHandle<()>,
    mux: JoinHandle<()>,
    seen: Arc<Mutex<Vec<String>>>,
    desktop: StubDesktop,
    _dir: tempfile::TempDir,
}

impl Rig {
    async fn start() -> Self {
        Self::refusing(0).await
    }

    /// A rig whose muxer closes the first `refused` connections unanswered.
    async fn refusing(refused: usize) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let cfg = fc_config(dir.path());
        let layout = VmLayout::new(&cfg, VM_ID).unwrap();
        std::fs::create_dir_all(layout.run_dir()).unwrap();
        let ca = TestCa::new();
        let desktop = StubDesktop::default();
        let (addr, stop, server) = serve_daemon(&ca, desktop.clone()).await;
        let (mux, seen) = bridge_mux(&layout.vsock_socket(), addr, refused);
        Self {
            cfg,
            ca,
            stop,
            server,
            mux,
            seen,
            desktop,
            _dir: dir,
        }
    }

    async fn stop(self) {
        self.mux.abort();
        let _ = self.stop.send(());
        self.server.await.unwrap();
    }
}

#[tokio::test]
async fn the_vsock_dialer_reaches_the_daemon_through_the_vsock_socket_with_mtls() {
    let rig = Rig::start().await;
    let dialer = VsockDialer::new(
        mtls(&rig.ca, RUNTIME_URI),
        TEST_DNS_NAME.to_string(),
        rig.cfg.clone(),
    );

    let channel = dialer.connect(&vm()).await.unwrap();
    let status = KeyDistributionClient::new(channel)
        .publish_keys(KeySet::default())
        .await
        .unwrap_err();

    assert_eq!(status.code(), Code::PermissionDenied, "{status}");
    assert_eq!(rig.seen.lock().unwrap().as_slice(), ["CONNECT 4231\n"]);
    rig.stop().await;
}

/// Asserts that `dialer` fails in the TLS handshake with the rig's daemon: the muxer bridged
/// one `CONNECT` (the vsock path worked) and the dialer reports the transport failure.
async fn assert_handshake_refused(rig: &Rig, dialer: VsockDialer) {
    let err = dialer.connect(&vm()).await.unwrap_err();
    assert!(err.to_string().starts_with(TRANSPORT_REFUSED), "{err}");
    assert_eq!(rig.seen.lock().unwrap().as_slice(), ["CONNECT 4231\n"]);
}

#[tokio::test]
async fn the_vsock_dialer_refuses_a_daemon_with_another_server_name() {
    let rig = Rig::start().await;
    let dialer = VsockDialer::new(
        mtls(&rig.ca, RUNTIME_URI),
        OTHER_NAME.to_string(),
        rig.cfg.clone(),
    );
    assert_handshake_refused(&rig, dialer).await;
    rig.stop().await;
}

#[tokio::test]
async fn the_vsock_dialer_refuses_a_daemon_from_an_untrusted_ca() {
    let rig = Rig::start().await;
    let dialer = VsockDialer::new(
        mtls(&TestCa::new(), RUNTIME_URI),
        TEST_DNS_NAME.to_string(),
        rig.cfg.clone(),
    );
    assert_handshake_refused(&rig, dialer).await;
    rig.stop().await;
}

/// A readiness cap short enough for a test that waits it out. A refused probe (dial, TLS 1.3
/// handshake, the daemon's alert on the first call) takes about 2-3 ms on localhost in a debug
/// build, so this still lets the probe be refused many times over before the cap.
const SHORT_READY_CAP: Duration = Duration::from_millis(50);
/// A readiness cap no passing test comes near.
const LONG_READY_CAP: Duration = Duration::from_secs(10);
/// The pause between probes in tests, so a retry costs no noticeable real time.
const TEST_READY_RETRY: Duration = Duration::from_millis(1);

/// A desktop driver reaching the rig's daemon with the client identity `tls`, probing every
/// [`TEST_READY_RETRY`] for at most `cap`.
fn ready_driver(rig: &Rig, tls: MtlsConfig, cap: Duration) -> GrpcDesktopDriver {
    let dialer = VsockDialer::new(tls, TEST_DNS_NAME.to_string(), rig.cfg.clone());
    let mut driver = GrpcDesktopDriver::with_dialer(Arc::new(dialer), Arc::new(KeyState::new()))
        .with_ready_timeout(cap);
    driver.ready_wait.retry = TEST_READY_RETRY;
    driver
}

/// The daemon is not up for the first dial: `ready` dials again and succeeds once a call
/// completes over mTLS (the stub's `UNIMPLEMENTED` answer counts).
#[tokio::test]
async fn ready_retries_until_the_daemon_answers_over_mtls() {
    let rig = Rig::refusing(1).await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);

    driver.ready(&vm()).await.unwrap();

    assert_eq!(rig.seen.lock().unwrap().as_slice(), ["CONNECT 4231\n"]);
    rig.stop().await;
}

/// A client certificate the daemon does not trust: the dial completes on the client side, but
/// no call does, so `ready` fails at its cap.
#[tokio::test]
async fn ready_fails_at_its_cap_when_the_daemon_refuses_the_client_certificate() {
    let rig = Rig::start().await;
    let stranger = TestCa::new().issue(RUNTIME_URI);
    let tls = MtlsConfig::from_pems(stranger.cert_pem, stranger.key_pem, rig.ca.ca_pem());
    let driver = ready_driver(&rig, tls, SHORT_READY_CAP);

    let err = driver.ready(&vm()).await.unwrap_err();

    assert_eq!(
        err.message(),
        format!("vm-daemon: vm {VM_ID} not ready within 50 ms")
    );
    rig.stop().await;
}

/// An input of `kind` with `args`, as the runtime hands it to the driver.
fn input(kind: &str, args: &[&str]) -> AgentInput {
    AgentInput {
        agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW".into(),
        display: 3,
        kind: kind.into(),
        args: args.iter().map(|a| (*a).to_string()).collect(),
        execution_token: "token".into(),
        tool_ref: format!("computer@1:{kind}"),
        arguments: b"{}".to_vec(),
        destination: "desktop".into(),
        credential_handle: String::new(),
    }
}

#[tokio::test]
async fn new_input_kinds_reach_the_daemon_unchanged_and_its_observation_comes_back() {
    let rig = Rig::start().await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);
    for (kind, args) in [
        ("wait_for", &["Saved", "10", "false"][..]),
        ("set_value", &["5", "6", "Blue"]),
        ("scroll", &["down", "3", "7", "8"]),
    ] {
        let sent = input(kind, args);
        let out = driver.agent_input(&vm(), &sent).await.unwrap();
        assert_eq!(out.result, OBSERVED, "{kind}");
        assert_eq!(out.content_type, OBSERVED_TYPE, "{kind}");
        let got = rig.desktop.inputs.lock().unwrap().pop().unwrap();
        assert_eq!((got.kind, got.args), (sent.kind, sent.args), "{kind}");
    }
    rig.stop().await;
}

/// Whether `driver` has noted that VM `vm_id`'s daemon has no `SetClock`.
fn noted_unsupported(driver: &GrpcDesktopDriver, vm_id: &str) -> bool {
    driver.clock_unsupported.lock().unwrap().contains(vm_id)
}

/// A daemon that predates `SetClock` answers UNIMPLEMENTED: the driver reports it as
/// unsupported rather than as an error, noted once per VM until the VM is forgotten.
#[tokio::test]
async fn set_clock_against_a_daemon_without_it_is_unsupported() {
    let rig = Rig::start().await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);

    let outcome = driver
        .set_clock(&vm(), std::time::SystemTime::now())
        .await
        .unwrap();

    assert_eq!(outcome, ClockOutcome::Unsupported);
    assert!(noted_unsupported(&driver, VM_ID));
    driver.forget(VM_ID);
    assert!(
        !noted_unsupported(&driver, VM_ID),
        "a new guest is noted afresh"
    );
    rig.stop().await;
}

/// A daemon that predates `PostRestore` answers UNIMPLEMENTED: the driver reports it as
/// unsupported (so the lifecycle falls back to `SetClock`), noted once per VM until forgotten.
#[tokio::test]
async fn post_restore_against_a_daemon_without_it_is_unsupported() {
    let rig = Rig::start().await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);
    let noted = |d: &GrpcDesktopDriver| d.post_restore_unsupported.lock().unwrap().contains(VM_ID);

    let outcome = driver
        .post_restore(&vm(), std::time::SystemTime::now())
        .await
        .unwrap();

    assert_eq!(outcome, PostRestoreOutcome::Unsupported);
    assert!(noted(&driver));
    driver.forget(VM_ID);
    assert!(!noted(&driver), "a new guest is noted afresh");
    rig.stop().await;
}

#[tokio::test]
async fn sync_filesystems_is_answered_by_the_daemon() {
    let rig = Rig::start().await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);
    driver.sync_filesystems(&vm()).await.unwrap();
    rig.stop().await;
}

#[path = "dial_conn_tests.rs"]
mod conn;
#[path = "dial_merge_tests.rs"]
mod merge;
#[path = "dial_scratch_tests.rs"]
mod scratch;
#[path = "dial_verify_tests.rs"]
mod verify_checked;
#[path = "dial_workspace_tests.rs"]
mod workspace;
