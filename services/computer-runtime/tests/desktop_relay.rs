//! The runtime's relay to a stub VM daemon over mTLS: a key push, then the input with its token;
//! and the desktop stream with the viewer's control tokens.
mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::actions::{args, decision, request, DECISION, TOOL};
use common::{Fixture, AGENT, USER};
use computer_runtime::api::ComputerService;
use computer_runtime::clock::FakeClock;
use computer_runtime::control::{Action, LockStore, MemLockStore};
use computer_runtime::desktop::{
    AgentInput, DesktopDriver, GrpcDesktopDriver, InputError, ProgramDriver,
};
use computer_runtime::driver::VmSpec;
use computer_runtime::execute::{
    input_of, ActionRequest, ActionStore, MemActions, Outcome, EVENT_REFUSED, MAX_RESULT_BYTES,
};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmKind;
use exec_token::KeySet;
use guard_proto::computer::v1::{EnsureRunningRequest, OpenStreamRequest};
use guard_proto::guard::v1::key_distribution_server::{KeyDistribution, KeyDistributionServer};
use guard_proto::guard::v1::{KeySet as ProtoKeySet, PublicKey, PublishKeysResponse};
use guard_proto::vmdaemon::v1::desktop_server::{Desktop, DesktopServer};
use guard_proto::vmdaemon::v1::{
    AgentInputRequest, AgentInputResponse, CheckPackagesRequest, CheckPackagesResponse,
    EnsureDesktopRequest, EnsureDesktopResponse, GetProgramLogMarksRequest,
    GetProgramLogMarksResponse, ListAgentProgramsRequest, ListAgentProgramsResponse,
    ProgramLogMark, ReinstallLocalDebsRequest, ReinstallPackagesRequest, ReinstallPackagesResponse,
    SetClockRequest, SetClockResponse, SetControlRequest, SetControlResponse,
    StopAgentProgramsRequest, StopAgentProgramsResponse, StopDesktopRequest, StopDesktopResponse,
    StreamDesktopRequest, StreamDesktopResponse, SyncFilesystemsRequest, SyncFilesystemsResponse,
};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use token_verify::keys::KeyState;
use tokio::sync::{mpsc, Notify};
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tonic::transport::Server;
use tonic::{Code, Request, Response, Status, Streaming};

/// What the stub daemon was sent, in order.
#[derive(Debug, Clone, PartialEq)]
enum Seen {
    Keys(ProtoKeySet),
    Input(AgentInputRequest),
    Stream(StreamDesktopRequest),
    StopPrograms(StopAgentProgramsRequest),
    ListPrograms(ListAgentProgramsRequest),
    LogMarks(GetProgramLogMarksRequest),
}

/// How the stub daemon fails an input.
type FailInput = fn() -> Status;

/// A VM daemon that records key pushes and inputs and refuses them with the given messages.
#[derive(Clone, Default)]
struct StubDaemon {
    seen: Arc<Mutex<Vec<Seen>>>,
    recorded: Arc<Notify>,
    refuse_keys: Option<&'static str>,
    refuse_input: Option<&'static str>,
    /// What the daemon does with each input instead of carrying it out.
    fail_input: Arc<Mutex<Option<FailInput>>>,
    /// Bytes of output the daemon answers each input with.
    result_len: usize,
}

impl StubDaemon {
    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    fn record(&self, seen: Seen) {
        self.seen.lock().unwrap().push(seen);
        self.recorded.notify_one();
    }

    /// What the daemon was sent once it holds `n` messages, or after 5 s, whichever is first.
    async fn wait_for(&self, n: usize) -> Vec<Seen> {
        let enough = async {
            while self.seen().len() < n {
                self.recorded.notified().await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), enough).await;
        self.seen()
    }
}

#[tonic::async_trait]
impl KeyDistribution for StubDaemon {
    async fn publish_keys(
        &self,
        request: Request<ProtoKeySet>,
    ) -> Result<Response<PublishKeysResponse>, Status> {
        self.record(Seen::Keys(request.into_inner()));
        match self.refuse_keys {
            Some(reason) => Err(Status::failed_precondition(reason)),
            None => Ok(Response::new(PublishKeysResponse { accepted: 1 })),
        }
    }
}

#[tonic::async_trait]
impl Desktop for StubDaemon {
    type StreamDesktopStream = ReceiverStream<Result<StreamDesktopResponse, Status>>;

    async fn start_checked_verify(
        &self,
        _request: Request<guard_proto::vmdaemon::v1::StartVerifyRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::StartVerifyResponse>, Status> {
        Err(Status::unimplemented("start_checked_verify"))
    }

    async fn repo_facts(
        &self,
        _request: Request<guard_proto::vmdaemon::v1::RepoFactsRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::RepoFactsResponse>, Status> {
        Err(Status::unimplemented("repo_facts"))
    }

    async fn ensure_desktop(
        &self,
        request: Request<EnsureDesktopRequest>,
    ) -> Result<Response<EnsureDesktopResponse>, Status> {
        let r = request.into_inner();
        Ok(Response::new(EnsureDesktopResponse {
            user: format!("agent-{}", r.agent_id.to_lowercase()),
            display: r.display,
            vnc_socket: "/run/magnet/vnc.sock".into(),
        }))
    }

    async fn stop_desktop(
        &self,
        _: Request<StopDesktopRequest>,
    ) -> Result<Response<StopDesktopResponse>, Status> {
        Ok(Response::new(StopDesktopResponse {}))
    }

    async fn stream_desktop(
        &self,
        request: Request<Streaming<StreamDesktopRequest>>,
    ) -> Result<Response<Self::StreamDesktopStream>, Status> {
        let mut inbound = request.into_inner();
        let first = inbound
            .message()
            .await?
            .ok_or_else(|| Status::invalid_argument("empty"))?;
        self.record(Seen::Stream(first));
        let (tx, rx) = mpsc::channel(1);
        let daemon = self.clone();
        tokio::spawn(async move {
            while let Ok(Some(m)) = inbound.message().await {
                daemon.record(Seen::Stream(m));
            }
            drop(tx);
        });
        Ok(Response::new(ReceiverStream::new(rx)))
    }

    async fn set_control(
        &self,
        _: Request<SetControlRequest>,
    ) -> Result<Response<SetControlResponse>, Status> {
        Ok(Response::new(SetControlResponse {}))
    }

    async fn agent_input(
        &self,
        request: Request<AgentInputRequest>,
    ) -> Result<Response<AgentInputResponse>, Status> {
        self.record(Seen::Input(request.into_inner()));
        let fail = *self.fail_input.lock().unwrap();
        if let Some(fail) = fail {
            return Err(fail());
        }
        match self.refuse_input {
            Some(reason) => Err(Status::failed_precondition(reason)),
            None => Ok(Response::new(AgentInputResponse {
                result: vec![0; self.result_len],
                ..AgentInputResponse::default()
            })),
        }
    }

    async fn check_packages(
        &self,
        _: Request<CheckPackagesRequest>,
    ) -> Result<Response<CheckPackagesResponse>, Status> {
        Ok(Response::new(CheckPackagesResponse::default()))
    }

    async fn reinstall_packages(
        &self,
        _: Request<ReinstallPackagesRequest>,
    ) -> Result<Response<ReinstallPackagesResponse>, Status> {
        Ok(Response::new(ReinstallPackagesResponse::default()))
    }

    async fn reinstall_local_debs(
        &self,
        _: Request<ReinstallLocalDebsRequest>,
    ) -> Result<Response<ReinstallPackagesResponse>, Status> {
        Err(Status::unimplemented("reinstall_local_debs"))
    }

    async fn stop_agent_programs(
        &self,
        request: Request<StopAgentProgramsRequest>,
    ) -> Result<Response<StopAgentProgramsResponse>, Status> {
        self.record(Seen::StopPrograms(request.into_inner()));
        Ok(Response::new(StopAgentProgramsResponse {}))
    }

    async fn list_agent_programs(
        &self,
        request: Request<ListAgentProgramsRequest>,
    ) -> Result<Response<ListAgentProgramsResponse>, Status> {
        self.record(Seen::ListPrograms(request.into_inner()));
        Ok(Response::new(ListAgentProgramsResponse {
            running: true,
            running_names: Vec::new(),
            exited: Vec::new(),
        }))
    }

    async fn get_program_log_marks(
        &self,
        request: Request<GetProgramLogMarksRequest>,
    ) -> Result<Response<GetProgramLogMarksResponse>, Status> {
        self.record(Seen::LogMarks(request.into_inner()));
        Ok(Response::new(GetProgramLogMarksResponse {
            marks: vec![
                ProgramLogMark {
                    name: "web".into(),
                    size: 7,
                    mtime_ns: 9,
                },
                ProgramLogMark {
                    name: "unasked".into(),
                    size: 1,
                    mtime_ns: 1,
                },
            ],
        }))
    }

    async fn set_clock(
        &self,
        _: Request<SetClockRequest>,
    ) -> Result<Response<SetClockResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn post_restore(
        &self,
        _: Request<guard_proto::vmdaemon::v1::PostRestoreRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::PostRestoreResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn reseed_entropy(
        &self,
        _: Request<guard_proto::vmdaemon::v1::ReseedEntropyRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::ReseedEntropyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn start_agent_programs(
        &self,
        _: Request<guard_proto::vmdaemon::v1::StartAgentProgramsRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::StartAgentProgramsResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn sync_filesystems(
        &self,
        _: Request<SyncFilesystemsRequest>,
    ) -> Result<Response<SyncFilesystemsResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn prepare_workspace(
        &self,
        _: Request<guard_proto::vmdaemon::v1::PrepareWorkspaceRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::PrepareWorkspaceResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn finish_workspace(
        &self,
        _: Request<guard_proto::vmdaemon::v1::FinishWorkspaceRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::FinishWorkspaceResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn merge_workspaces(
        &self,
        _: Request<guard_proto::vmdaemon::v1::MergeWorkspacesRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::MergeWorkspacesResponse>, Status> {
        Err(Status::unimplemented("merge_workspaces"))
    }

    async fn start_verify(
        &self,
        _: Request<guard_proto::vmdaemon::v1::StartVerifyRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::StartVerifyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn get_verify(
        &self,
        _: Request<guard_proto::vmdaemon::v1::GetVerifyRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::GetVerifyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn stop_verify(
        &self,
        _: Request<guard_proto::vmdaemon::v1::StopVerifyRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::StopVerifyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn clear_task_scratch(
        &self,
        _: Request<guard_proto::vmdaemon::v1::ClearTaskScratchRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::ClearTaskScratchResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }

    async fn list_interfaces(
        &self,
        _: Request<guard_proto::vmdaemon::v1::ListInterfacesRequest>,
    ) -> Result<Response<guard_proto::vmdaemon::v1::ListInterfacesResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
}

fn mtls(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// The runtime's key state as the guard's push leaves it: one key and an opaque signed set.
fn published_keys() -> Arc<KeyState> {
    let key = PublicKey {
        kid: "guard-1".into(),
        ed25519: vec![7; 32],
        ..PublicKey::default()
    };
    let mut set = KeySet::new();
    assert!(set.insert(&key.kid, &key.ed25519, 0, u64::MAX / 2));
    let state = KeyState::new();
    state.replace(
        set,
        ProtoKeySet {
            keys: vec![key],
            signed_key_set: "v4.public.signed-by-the-guard-root".into(),
        },
    );
    Arc::new(state)
}

/// A lifecycle executing actions through a `GrpcDesktopDriver` against `daemon`.
struct Relay {
    lifecycle: Arc<Lifecycle>,
    desktops: Arc<GrpcDesktopDriver>,
    actions: Arc<MemActions>,
    keys: Arc<KeyState>,
    clock: Arc<FakeClock>,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn relay(daemon: &StubDaemon) -> Relay {
    let ca = TestCa::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let serve = Server::builder()
        .tls_config(mtls(&ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(DesktopServer::new(daemon.clone()))
        .add_service(KeyDistributionServer::new(daemon.clone()))
        .serve_with_incoming(TcpListenerStream::new(listener));
    let server = tokio::spawn(async move { serve.await.unwrap() });
    let keys = published_keys();
    let desktops = Arc::new(GrpcDesktopDriver::new(
        mtls(&ca, "spiffe://magnet.local/computer-runtime"),
        format!("https://{TEST_DNS_NAME}:{port}"),
        TEST_DNS_NAME.into(),
        keys.clone(),
    ));
    let f = Fixture::new();
    let actions = Arc::new(MemActions::new());
    actions.add_decision(USER, DECISION, decision());
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            common::IMAGE.into(),
        )
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone())
        .with_locks(locks as Arc<dyn LockStore>)
        .with_actions(actions.clone() as Arc<dyn ActionStore>),
    );
    Relay {
        lifecycle,
        desktops,
        actions,
        keys,
        clock: f.clock,
        server,
    }
}

/// The click `request()` names, with a destination and credential handle to relay.
fn click() -> ActionRequest {
    ActionRequest {
        destination: "https://example.test".into(),
        credential_handle: "cred-1".into(),
        ..request()
    }
}

#[allow(clippy::result_large_err)]
async fn execute(r: &Relay, req: &ActionRequest) -> Result<(), Status> {
    let input = input_of(TOOL, &args()).unwrap();
    r.lifecycle.execute_action(req, &input).await.map(|_| ())
}

/// The input the daemon must get for `req` on display 1.
fn expected_input(req: &ActionRequest) -> AgentInputRequest {
    AgentInputRequest {
        agent_id: AGENT.into(),
        display: 1,
        kind: "click".into(),
        args: vec!["1".into()],
        execution_token: req.execution_token.clone(),
        tool_ref: TOOL.into(),
        arguments: req.arguments.clone(),
        destination: req.destination.clone(),
        credential_handle: req.credential_handle.clone(),
    }
}

#[tokio::test]
async fn a_runtime_stop_of_programs_names_the_agent_and_needs_no_token_or_key_push() {
    let daemon = StubDaemon::default();
    let r = relay(&daemon).await;
    let vm = r
        .lifecycle
        .ensure_running(&common::shared(USER))
        .await
        .unwrap();
    r.desktops.stop_programs(&vm.spec(), AGENT).await.unwrap();
    let want = StopAgentProgramsRequest {
        agent_id: AGENT.into(),
    };
    assert_eq!(daemon.seen(), [Seen::StopPrograms(want)]);
}

#[tokio::test]
async fn asking_for_running_programs_names_the_agent_and_returns_the_daemons_answer() {
    let daemon = StubDaemon::default();
    let r = relay(&daemon).await;
    let vm = r
        .lifecycle
        .ensure_running(&common::shared(USER))
        .await
        .unwrap();
    let running = r.desktops.has_running_programs(&vm.spec(), AGENT).await;
    assert!(running.unwrap());
    let want = ListAgentProgramsRequest {
        agent_id: AGENT.into(),
    };
    assert_eq!(daemon.seen(), [Seen::ListPrograms(want)]);
}

#[tokio::test]
async fn asking_for_log_marks_names_the_agent_and_keeps_only_the_programs_asked_for() {
    let daemon = StubDaemon::default();
    let r = relay(&daemon).await;
    let vm = r
        .lifecycle
        .ensure_running(&common::shared(USER))
        .await
        .unwrap();
    let names = vec!["web".to_string(), "api".to_string()];
    let marks = r
        .desktops
        .program_log_marks(&vm.spec(), AGENT, &names)
        .await
        .unwrap();
    let web = computer_runtime::desktop::ProgramLogMark {
        size: 7,
        mtime_ns: 9,
    };
    assert_eq!(
        marks.into_iter().collect::<Vec<_>>(),
        [("web".to_string(), web)]
    );
    let want = GetProgramLogMarksRequest {
        agent_id: AGENT.into(),
        names,
    };
    assert_eq!(daemon.seen(), [Seen::LogMarks(want)]);
}

#[tokio::test]
async fn each_input_follows_a_push_of_the_runtime_key_set_and_carries_the_token() {
    let daemon = StubDaemon::default();
    let r = relay(&daemon).await;
    let req = click();
    execute(&r, &req).await.unwrap();
    let published = r.keys.published();
    assert_eq!(
        daemon.seen(),
        vec![
            Seen::Keys(published.clone()),
            Seen::Input(expected_input(&req))
        ]
    );
    let Seen::Keys(relayed) = &daemon.seen()[0] else {
        unreachable!()
    };
    assert_eq!(
        relayed.signed_key_set, "v4.public.signed-by-the-guard-root",
        "the guard's signed set is relayed unchanged"
    );
    assert_eq!(r.actions.status_of(DECISION).as_deref(), Some("executed"));
}

#[tokio::test]
async fn a_refused_key_push_still_sends_the_input() {
    let daemon = StubDaemon {
        refuse_keys: Some("key_set_unsigned"),
        ..StubDaemon::default()
    };
    let r = relay(&daemon).await;
    let req = click();
    execute(&r, &req).await.unwrap();
    assert_eq!(
        daemon.seen(),
        vec![
            Seen::Keys(r.keys.published()),
            Seen::Input(expected_input(&req))
        ]
    );
    assert_eq!(r.actions.status_of(DECISION).as_deref(), Some("executed"));
}

#[tokio::test]
async fn an_output_of_the_full_result_cap_decodes_and_is_passed_on() {
    // Over tonic's default 4 MiB decode limit once framed: the driver must raise it.
    let daemon = StubDaemon {
        result_len: MAX_RESULT_BYTES,
        ..StubDaemon::default()
    };
    let r = relay(&daemon).await;
    let input = input_of(TOOL, &args()).unwrap();
    let outcome = r.lifecycle.execute_action(&click(), &input).await.unwrap();
    let Outcome::Executed(output) = outcome else {
        panic!("not executed: {outcome:?}")
    };
    assert_eq!(output.result.len(), MAX_RESULT_BYTES);
}

#[tokio::test]
async fn a_daemon_refusal_consumes_the_decision_as_execution_failed() {
    for (refusal, surfaced) in [
        ("token_invalid", "vm_token_refused"),
        ("display_mismatch", "vm_display_mismatch"),
    ] {
        let daemon = StubDaemon {
            refuse_input: Some(refusal),
            ..StubDaemon::default()
        };
        let r = relay(&daemon).await;
        let err = execute(&r, &click()).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, surfaced),
            "{refusal}"
        );
        assert_eq!(r.actions.status_of(DECISION).as_deref(), Some("failed"));
        let refusals: Vec<_> = r
            .actions
            .events()
            .iter()
            .filter(|ev| ev.event_type == EVENT_REFUSED)
            .map(|ev| ev.payload["reason"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(refusals, ["execution_failed"], "{refusal}");
    }
}

/// Kills the stub's call, so the client sees a broken call and no answer from the daemon.
fn break_the_call() -> Status {
    panic!("the stub daemon dies mid-input")
}

/// The daemon's own answer and a broken call, over the wire: `daemon_answered_failure`'s table has
/// the codes tonic's client makes from HTTP/2 errors.
#[tokio::test]
async fn only_the_daemons_own_answer_counts_as_a_failed_input() {
    let cases: [(FailInput, bool); 2] = [
        (|| Status::internal("desktop_failed"), true),
        (break_the_call, false),
    ];
    let daemon = StubDaemon::default();
    let r = relay(&daemon).await;
    let vm = VmSpec {
        id: ulid::Ulid::generate().to_string(),
        user_id: USER.into(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: common::IMAGE.into(),
        size: None,
        fresh_root: false,
    };
    let input = AgentInput {
        agent_id: AGENT.into(),
        display: 1,
        kind: "start_program".into(),
        args: vec!["web".into()],
        execution_token: String::new(),
        tool_ref: String::new(),
        arguments: Vec::new(),
        destination: String::new(),
        credential_handle: String::new(),
    };
    for (fail_input, answered) in cases {
        *daemon.fail_input.lock().unwrap() = Some(fail_input);
        let err = r.desktops.agent_input(&vm, &input).await;
        match err.unwrap_err() {
            InputError::Failed(_) => assert!(answered),
            InputError::Driver(_) => assert!(!answered),
            other => panic!("{other:?}"),
        }
    }
}

/// What the stub daemon gets for a stream message: the first names the agent.
fn to_daemon(agent_id: &str, data: &[u8], control_token: &str) -> Seen {
    let (agent_id, data, control_token) = (agent_id.into(), data.to_vec(), control_token.into());
    Seen::Stream(StreamDesktopRequest {
        agent_id,
        data,
        control_token,
    })
}

/// What the viewer sends on `OpenStream`: the first names the user and agent.
fn from_viewer(user_id: &str, agent_id: &str, data: &[u8], token: &str) -> OpenStreamRequest {
    let (user_id, agent_id, control_token) = (user_id.into(), agent_id.into(), token.into());
    OpenStreamRequest {
        user_id,
        agent_id,
        data: data.to_vec(),
        control_token,
    }
}

#[tokio::test]
async fn open_stream_pushes_keys_first_and_forwards_control_tokens_in_order() {
    let daemon = StubDaemon::default();
    let r = relay(&daemon).await;
    let env = common::grpc::spawn(ComputerService::new(r.lifecycle.clone()), ()).await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let (user_id, agent_id) = (USER.into(), AGENT.into());
    let ensure = EnsureRunningRequest { user_id, agent_id };
    api.ensure_running(ensure).await.unwrap();
    let (tx, rx) = mpsc::channel(4);
    tx.send(from_viewer(USER, AGENT, b"", "")).await.unwrap();
    let inbound = api.open_stream(ReceiverStream::new(rx)).await.unwrap();
    let control = &r.lifecycle.control;
    control
        .apply(USER, AGENT, Action::TakeOver, None)
        .await
        .unwrap();
    let expiry = || async { control.get(USER, AGENT).await.unwrap().expires_at };
    let held_until = expiry().await;
    r.clock.advance(60);

    tx.send(from_viewer("", "", b"", "ctl-1")).await.unwrap();
    daemon.wait_for(4).await;
    assert_eq!(expiry().await, held_until, "a token alone is no activity");

    tx.send(from_viewer("", "", b"key", "ctl-2")).await.unwrap();
    let keys = Seen::Keys(r.keys.published());
    assert_eq!(
        daemon.wait_for(7).await,
        vec![
            keys.clone(),
            to_daemon(AGENT, b"", ""),
            keys.clone(),
            to_daemon("", b"", "ctl-1"),
            keys,
            to_daemon("", b"", "ctl-2"),
            to_daemon("", b"key", ""),
        ],
        "keys precede the stream and each token; a token precedes its message's data"
    );
    assert_ne!(expiry().await, held_until, "viewer bytes are activity");
    drop((tx, inbound));
}
