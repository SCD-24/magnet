//! Tests of the workspace and verify calls of `GrpcDesktopDriver` against the stub daemon of
//! `dial_tests.rs`, reached over an in-memory pipe so tokio time can be paused.

use guard_proto::vmdaemon::v1::VerifyState as Wire;
use hyper_util::rt::TokioIo;
use tokio::io::DuplexStream;
use tonic::transport::{Channel, Endpoint};
use tower::service_fn;

use super::*;
use crate::desktop::{
    FinishedWorkspace, PreparedWorkspace, VerifyCheck, VerifyDriver, VerifyResult, VerifySpec,
    VerifyState, VerifyStatus, WorkspaceDriver, WorkspaceRequest, FINISH_WORKSPACE_DEADLINE_S,
    PREPARE_WORKSPACE_DEADLINE_S, VERIFY_CALL_DEADLINE_S,
};
use crate::driver::DriverError;

/// Bytes buffered each way of the in-memory connection.
const PIPE_BYTES: usize = 64 * 1024;
/// The agent the calls are for.
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
/// The sub-agent the workspace calls are for.
const SUB_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
/// The verify run.
const RUN: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";

/// Dials the stub daemon over an in-memory pipe, one per call.
pub(super) struct PipeDialer(StubDesktop);

#[async_trait::async_trait]
impl DaemonDialer for PipeDialer {
    async fn connect(&self, _vm: &VmSpec) -> Result<Channel, DriverError> {
        let (client, server) = tokio::io::duplex(PIPE_BYTES);
        let incoming = tokio_stream::once(Ok::<DuplexStream, std::io::Error>(server));
        tokio::spawn(
            Server::builder()
                .add_service(DesktopServer::new(self.0.clone()))
                .serve_with_incoming(incoming),
        );
        let mut client = Some(client);
        Endpoint::from_static("http://stub")
            .connect_with_connector(service_fn(move |_| {
                let io = client.take().map(TokioIo::new);
                async move { io.ok_or_else(|| std::io::Error::other("one connection")) }
            }))
            .await
            .map_err(|e| DriverError::new(e.to_string()))
    }
}

/// A driver reaching `stub`, and `stub` to set answers on and read requests from.
pub(super) fn piped(stub: StubDesktop) -> (GrpcDesktopDriver, StubDesktop) {
    let dialer = Arc::new(PipeDialer(stub.clone()));
    (
        GrpcDesktopDriver::with_dialer(dialer, Arc::new(KeyState::new())),
        stub,
    )
}

/// Every request the stub daemon got so far, in order.
fn requests(stub: &StubDesktop) -> Vec<WorkRequest> {
    stub.work.lock().unwrap().requests.clone()
}

fn workspace_request(repo_path: Option<&str>) -> WorkspaceRequest {
    WorkspaceRequest {
        agent_id: AGENT.into(),
        sub_agent_id: SUB_AGENT.into(),
        repo_path: repo_path.map(str::to_string),
        base_ref: "main".into(),
        request_id: "req-1".into(),
    }
}

#[tokio::test(start_paused = true)]
async fn prepare_workspace_sends_each_field_and_maps_the_answer() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().prepared = pb::PrepareWorkspaceResponse {
        path: format!("~/.sub-agents/{SUB_AGENT}"),
        kind: "worktree".into(),
        branch: format!("sub/{SUB_AGENT}"),
        base_sha: "abc123".into(),
    };

    let made = driver
        .prepare_workspace(&vm(), &workspace_request(Some("~/repo")))
        .await
        .unwrap();
    driver
        .prepare_workspace(&vm(), &workspace_request(None))
        .await
        .unwrap();

    let expected = PreparedWorkspace {
        path: format!("~/.sub-agents/{SUB_AGENT}"),
        kind: "worktree".into(),
        branch: format!("sub/{SUB_AGENT}"),
        base_sha: "abc123".into(),
    };
    assert_eq!(made, expected);
    let sent = |repo_path: &str| {
        WorkRequest::Prepare(pb::PrepareWorkspaceRequest {
            agent_id: AGENT.into(),
            sub_agent_id: SUB_AGENT.into(),
            repo_path: repo_path.into(),
            base_ref: "main".into(),
            request_id: "req-1".into(),
        })
    };
    assert_eq!(requests(&stub), [sent("~/repo"), sent("")]);
}

#[tokio::test(start_paused = true)]
async fn finish_workspace_sends_each_field_and_maps_the_answer() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().finished = pb::FinishWorkspaceResponse {
        kept: true,
        head_sha: "def456".into(),
    };

    let vm = vm();
    let with_repo = driver.finish_workspace(&vm, AGENT, SUB_AGENT, Some("~/repo"), "abc123");
    let finished = with_repo.await.unwrap();
    let folder = driver.finish_workspace(&vm, AGENT, SUB_AGENT, None, "");
    folder.await.unwrap();

    let expected = FinishedWorkspace {
        kept: true,
        head_sha: "def456".into(),
    };
    assert_eq!(finished, expected);
    let sent = |repo_path: &str, base_sha: &str| {
        WorkRequest::Finish(pb::FinishWorkspaceRequest {
            agent_id: AGENT.into(),
            sub_agent_id: SUB_AGENT.into(),
            base_sha: base_sha.into(),
            repo_path: repo_path.into(),
        })
    };
    assert_eq!(requests(&stub), [sent("~/repo", "abc123"), sent("", "")]);
}

fn verify_spec(setup: Option<(String, u32)>) -> VerifySpec {
    let check = |id: &str, command: &str, timeout_s| VerifyCheck {
        id: id.into(),
        command: command.into(),
        timeout_s,
        ..Default::default()
    };
    VerifySpec {
        agent_id: AGENT.into(),
        run_id: RUN.into(),
        repo_path: "~/repo".into(),
        commit_sha: "abc123".into(),
        setup,
        checks: vec![
            check("fmt", "cargo fmt", 60),
            check("test", "cargo test", 600),
        ],
        cache_key: "cache-1".into(),
        ..Default::default()
    }
}

fn wire_start(setup: Option<pb::VerifyCommand>) -> WorkRequest {
    let check = |id: &str, command: &str, timeout_s| pb::VerifyCheck {
        id: id.into(),
        command: command.into(),
        timeout_s,
        ..Default::default()
    };
    WorkRequest::Start(pb::StartVerifyRequest {
        agent_id: AGENT.into(),
        run_id: RUN.into(),
        repo_path: "~/repo".into(),
        commit_sha: "abc123".into(),
        setup,
        checks: vec![
            check("fmt", "cargo fmt", 60),
            check("test", "cargo test", 600),
        ],
        cache_key: "cache-1".into(),
        ..Default::default()
    })
}

#[tokio::test(start_paused = true)]
async fn start_verify_sends_each_field_and_an_absent_setup_unset() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().started.state = Wire::Running.into();

    let setup = Some(("make deps".to_string(), 120));
    let state = driver.start_verify(&vm(), &verify_spec(setup)).await;
    driver
        .start_verify(&vm(), &verify_spec(None))
        .await
        .unwrap();

    assert_eq!(state.unwrap(), VerifyState::Running);
    let setup = pb::VerifyCommand {
        command: "make deps".into(),
        timeout_s: 120,
        ..Default::default()
    };
    assert_eq!(requests(&stub), [wire_start(Some(setup)), wire_start(None)]);
}

#[tokio::test(start_paused = true)]
async fn every_wire_state_maps_and_an_unknown_value_is_unknown() {
    let (driver, stub) = piped(StubDesktop::default());
    for (wire, state) in [
        (Wire::Unspecified as i32, VerifyState::Unknown),
        (Wire::Queued as i32, VerifyState::Queued),
        (Wire::Running as i32, VerifyState::Running),
        (Wire::Done as i32, VerifyState::Done),
        (Wire::Lost as i32, VerifyState::Lost),
        (Wire::Unknown as i32, VerifyState::Unknown),
        (99, VerifyState::Unknown),
    ] {
        stub.work.lock().unwrap().started.state = wire;
        stub.work.lock().unwrap().status.state = wire;
        let started = driver.start_verify(&vm(), &verify_spec(None)).await;
        assert_eq!(started.unwrap(), state, "start {wire}");
        let got = driver.get_verify(&vm(), RUN).await.unwrap();
        assert_eq!(got.state, state, "get {wire}");
    }
}

fn wire_result(id: &str, exit_code: i32, ran: bool) -> pb::VerifyCheckResult {
    pb::VerifyCheckResult {
        id: id.into(),
        exit_code,
        duration_ms: 1500,
        output_tail: format!("{id} output"),
        timed_out: !ran,
        ran,
        ..Default::default()
    }
}

fn result(id: &str, exit_code: i32, ran: bool) -> VerifyResult {
    VerifyResult {
        id: id.into(),
        exit_code,
        duration_ms: 1500,
        output_tail: format!("{id} output"),
        timed_out: !ran,
        ran,
        ..Default::default()
    }
}

#[tokio::test(start_paused = true)]
async fn get_verify_sends_the_run_and_maps_each_field_with_results_in_order() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().status = pb::GetVerifyResponse {
        state: Wire::Done.into(),
        setup: Some(wire_result("", 0, true)),
        results: vec![wire_result("fmt", 0, true), wire_result("test", 1, false)],
        stopped: true,
        error: "tree_failed".into(),
    };

    let status = driver.get_verify(&vm(), RUN).await.unwrap();

    let expected = VerifyStatus {
        state: VerifyState::Done,
        setup: Some(result("", 0, true)),
        results: vec![result("fmt", 0, true), result("test", 1, false)],
        stopped: true,
        error: "tree_failed".into(),
    };
    assert_eq!(status, expected);
    let get = pb::GetVerifyRequest { run_id: RUN.into() };
    assert_eq!(requests(&stub), [WorkRequest::Get(get)]);
}

#[tokio::test(start_paused = true)]
async fn get_verify_without_a_setup_answers_none_and_stop_sends_the_run() {
    let (driver, stub) = piped(StubDesktop::default());

    let status = driver.get_verify(&vm(), RUN).await.unwrap();
    driver.stop_verify(&vm(), RUN).await.unwrap();

    assert_eq!(status.setup, None);
    let get = pb::GetVerifyRequest { run_id: RUN.into() };
    let stop = pb::StopVerifyRequest { run_id: RUN.into() };
    let sent = [WorkRequest::Get(get), WorkRequest::Stop(stop)];
    assert_eq!(requests(&stub), sent);
}

#[test]
fn a_verify_result_does_not_print_its_output() {
    let printed = format!("{:?}", result("test", 1, true));
    assert!(!printed.contains("test output"), "{printed}");
}

/// The error each of the five calls ends with against `stub`.
async fn every_call_error(driver: &GrpcDesktopDriver) -> Vec<String> {
    let req = workspace_request(Some("~/repo"));
    vec![
        driver.prepare_workspace(&vm(), &req).await.unwrap_err(),
        driver
            .finish_workspace(&vm(), AGENT, SUB_AGENT, None, "")
            .await
            .unwrap_err(),
        driver
            .start_verify(&vm(), &verify_spec(None))
            .await
            .unwrap_err(),
        driver.get_verify(&vm(), RUN).await.unwrap_err(),
        driver.stop_verify(&vm(), RUN).await.unwrap_err(),
    ]
    .into_iter()
    .map(|e| e.message().to_string())
    .collect()
}

#[tokio::test(start_paused = true)]
async fn a_daemon_refusal_surfaces_its_code_and_message() {
    let (driver, stub) = piped(StubDesktop::default());
    let refusal = (Code::FailedPrecondition, "workspace_refused".to_string());
    stub.work.lock().unwrap().refusal = Some(refusal);

    let expected = format!("vm-daemon: {}: workspace_refused", Code::FailedPrecondition);
    assert_eq!(every_call_error(&driver).await, vec![expected; 5]);
}

#[tokio::test(start_paused = true)]
async fn a_stalled_call_ends_at_its_deadline() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().stall = true;

    let begun = tokio::time::Instant::now();
    let req = workspace_request(None);
    let err = driver.prepare_workspace(&vm(), &req).await.unwrap_err();
    assert_eq!(err.message(), "vm-daemon: workspace deadline exceeded");
    assert_eq!(
        begun.elapsed(),
        Duration::from_secs(PREPARE_WORKSPACE_DEADLINE_S)
    );

    let begun = tokio::time::Instant::now();
    let vm = vm();
    let finish = driver.finish_workspace(&vm, AGENT, SUB_AGENT, None, "");
    assert_eq!(finish.await.unwrap_err().message(), err.message());
    assert_eq!(
        begun.elapsed(),
        Duration::from_secs(FINISH_WORKSPACE_DEADLINE_S)
    );

    let begun = tokio::time::Instant::now();
    let errors = every_verify_error(&driver).await;
    assert_eq!(errors, ["vm-daemon: verify deadline exceeded"; 3].to_vec());
    assert_eq!(
        begun.elapsed(),
        Duration::from_secs(3 * VERIFY_CALL_DEADLINE_S)
    );
}

/// The error each of the three verify calls ends with.
async fn every_verify_error(driver: &GrpcDesktopDriver) -> Vec<String> {
    vec![
        driver
            .start_verify(&vm(), &verify_spec(None))
            .await
            .unwrap_err(),
        driver.get_verify(&vm(), RUN).await.unwrap_err(),
        driver.stop_verify(&vm(), RUN).await.unwrap_err(),
    ]
    .into_iter()
    .map(|e| e.message().to_string())
    .collect()
}
