//! Tests of `flush.rs`: the client against a stub daemon over an in-memory connection, and the
//! fake's recording of the call.

use std::sync::{Arc, Mutex};

use guard_proto::vmdaemon::v1::desktop_server::{Desktop, DesktopServer};
use guard_proto::vmdaemon::v1::{self as pb, FlushSharedRequest, FlushSharedResponse};
use hyper_util::rt::TokioIo;
use tokio::io::DuplexStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::{Request, Response, Status, Streaming};
use tower::service_fn;

use super::*;
use crate::desktop::{DaemonDialer, FakeDesktopDriver};
use crate::driver::DriverError;
use crate::machine::VmKind;

/// Bytes buffered each way of the in-memory connection.
const PIPE_BYTES: usize = 64 * 1024;

fn vm() -> VmSpec {
    VmSpec {
        id: "01J9ZK3Q4R5S6T7V8W9XYZABCD".to_string(),
        user_id: "user".to_string(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: "base-1".to_string(),
        size: None,
        fresh_root: false,
    }
}

/// How the stub daemon answers `FlushShared`.
#[derive(Clone)]
enum Answer {
    Report(FlushSharedResponse),
    Hang,
    Refuse(tonic::Code),
}

/// A stub daemon that records the requests of `FlushShared` and answers as told; every other
/// call is unimplemented.
#[derive(Clone)]
struct Stub {
    answer: Answer,
    requests: Arc<Mutex<Vec<FlushSharedRequest>>>,
}

#[async_trait::async_trait]
impl Desktop for Stub {
    type StreamDesktopStream = tokio_stream::Empty<Result<pb::StreamDesktopResponse, Status>>;

    async fn start_checked_verify(
        &self,
        _request: Request<pb::StartVerifyRequest>,
    ) -> Result<Response<pb::StartVerifyResponse>, Status> {
        Err(Status::unimplemented("start_checked_verify"))
    }

    async fn repo_facts(
        &self,
        _request: Request<pb::RepoFactsRequest>,
    ) -> Result<Response<pb::RepoFactsResponse>, Status> {
        Err(Status::unimplemented("repo_facts"))
    }

    async fn flush_shared(
        &self,
        request: Request<FlushSharedRequest>,
    ) -> Result<Response<FlushSharedResponse>, Status> {
        self.requests.lock().unwrap().push(request.into_inner());
        match &self.answer {
            Answer::Report(r) => Ok(Response::new(*r)),
            Answer::Hang => std::future::pending().await,
            Answer::Refuse(code) => Err(Status::new(*code, "stub")),
        }
    }
    async fn stream_desktop(
        &self,
        _: Request<Streaming<pb::StreamDesktopRequest>>,
    ) -> Result<Response<Self::StreamDesktopStream>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn agent_input(
        &self,
        _: Request<pb::AgentInputRequest>,
    ) -> Result<Response<pb::AgentInputResponse>, Status> {
        Err(Status::unimplemented("stub"))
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
        Err(Status::unimplemented("stub"))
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
    async fn set_clock(
        &self,
        _: Request<pb::SetClockRequest>,
    ) -> Result<Response<pb::SetClockResponse>, Status> {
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
        Err(Status::unimplemented("stub"))
    }
    async fn prepare_workspace(
        &self,
        _: Request<pb::PrepareWorkspaceRequest>,
    ) -> Result<Response<pb::PrepareWorkspaceResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn finish_workspace(
        &self,
        _: Request<pb::FinishWorkspaceRequest>,
    ) -> Result<Response<pb::FinishWorkspaceResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn merge_workspaces(
        &self,
        _: Request<pb::MergeWorkspacesRequest>,
    ) -> Result<Response<pb::MergeWorkspacesResponse>, Status> {
        Err(Status::unimplemented("merge_workspaces"))
    }
    async fn start_verify(
        &self,
        _: Request<pb::StartVerifyRequest>,
    ) -> Result<Response<pb::StartVerifyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn get_verify(
        &self,
        _: Request<pb::GetVerifyRequest>,
    ) -> Result<Response<pb::GetVerifyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
    async fn stop_verify(
        &self,
        _: Request<pb::StopVerifyRequest>,
    ) -> Result<Response<pb::StopVerifyResponse>, Status> {
        Err(Status::unimplemented("stub"))
    }
}

/// Dials the stub daemon over an in-memory pipe, or fails as an unreachable daemon does.
struct PipeDialer(Option<Stub>);

#[async_trait::async_trait]
impl DaemonDialer for PipeDialer {
    async fn connect(&self, _vm: &VmSpec) -> Result<Channel, DriverError> {
        let stub = self
            .0
            .clone()
            .ok_or_else(|| DriverError::new("vm-daemon: unreachable"))?;
        let (client, server) = tokio::io::duplex(PIPE_BYTES);
        tokio::spawn(
            Server::builder()
                .add_service(DesktopServer::new(stub))
                .serve_with_incoming(tokio_stream::once(Ok::<DuplexStream, std::io::Error>(
                    server,
                ))),
        );
        let mut client = Some(client);
        let channel = Endpoint::from_static("http://stub")
            .connect_with_connector(service_fn(move |_| {
                let io = client.take().map(TokioIo::new);
                async move { io.ok_or_else(|| std::io::Error::other("one connection")) }
            }))
            .await
            .map_err(|e| DriverError::new(e.to_string()))?;
        Ok(channel)
    }
}

fn driver(stub: Option<Stub>) -> GrpcDesktopDriver {
    let keys = Arc::new(token_verify::keys::KeyState::new());
    GrpcDesktopDriver::with_dialer(Arc::new(PipeDialer(stub)), keys)
}

fn stub(answer: Answer) -> Stub {
    Stub {
        answer,
        requests: Arc::default(),
    }
}

#[tokio::test(start_paused = true)]
async fn a_daemon_report_maps_to_a_report_and_the_request_carries_the_daemon_deadline() {
    let response = FlushSharedResponse {
        sync_enabled: true,
        uploaded: 1,
        pending: 2,
        refused: 3,
        unattributable: 4,
        dropped: 5,
    };
    let stub = stub(Answer::Report(response));
    let outcome = driver(Some(stub.clone())).flush_shared(&vm()).await;

    let report = FlushReport {
        sync_enabled: true,
        uploaded: 1,
        pending: 2,
        refused: 3,
        unattributable: 4,
        dropped: 5,
    };
    assert_eq!(outcome, FlushOutcome::Report(report));
    let sent = stub.requests.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].deadline_ms, FLUSH_DAEMON_DEADLINE_MS);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_never_answers_times_out() {
    let outcome = driver(Some(stub(Answer::Hang))).flush_shared(&vm()).await;
    assert_eq!(outcome, FlushOutcome::TimedOut);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_cannot_be_dialed_is_unreachable() {
    let outcome = driver(None).flush_shared(&vm()).await;
    assert_eq!(outcome, FlushOutcome::Unreachable);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_error_is_an_error_and_a_lost_connection_is_unreachable() {
    let refused = |code| async move {
        let stub = stub(Answer::Refuse(code));
        driver(Some(stub)).flush_shared(&vm()).await
    };
    assert_eq!(refused(tonic::Code::Internal).await, FlushOutcome::Failed);
    assert_eq!(
        refused(tonic::Code::Unavailable).await,
        FlushOutcome::Unreachable
    );
}

#[tokio::test]
async fn the_fake_records_the_call_and_answers_the_report() {
    let fake = FakeDesktopDriver::new();
    let report = FlushReport {
        sync_enabled: true,
        uploaded: 3,
        ..FlushReport::default()
    };
    fake.set_flush_report(report);

    assert_eq!(fake.flush_shared(&vm()).await, FlushOutcome::Report(report));
    let calls = fake.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].op, "flush_shared");
    assert_eq!(calls[0].vm_id, vm().id);
}

#[tokio::test]
async fn the_fake_simulates_each_failure_and_honours_fail_on() {
    let fake = FakeDesktopDriver::new();
    for failure in [
        FlushOutcome::TimedOut,
        FlushOutcome::Unreachable,
        FlushOutcome::Failed,
    ] {
        fake.set_flush_outcome(failure);
        assert_eq!(fake.flush_shared(&vm()).await, failure);
    }
    fake.set_flush_outcome(FlushOutcome::Report(FlushReport::default()));
    fake.fail_on("flush_shared");
    assert_eq!(fake.flush_shared(&vm()).await, FlushOutcome::Failed);
    assert_eq!(fake.calls().len(), 4);
}

#[tokio::test]
async fn the_fake_marks_how_many_calls_another_fake_had_seen_at_each_flush() {
    let fake = FakeDesktopDriver::new();
    let seen = Arc::new(Mutex::new(0_usize));
    let reader = seen.clone();
    fake.on_flush(move || *reader.lock().unwrap());

    fake.flush_shared(&vm()).await;
    *seen.lock().unwrap() = 2;
    fake.flush_shared(&vm()).await;

    assert_eq!(fake.flush_marks(), [0, 2]);
}
