//! `StartAgentPrograms` behind the real mTLS listener: only the Computer Runtime may start an
//! agent's recorded programs, and each program gets its own result.

use std::sync::Arc;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{ProgramStart, StartAgentProgramsRequest};
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use super::DesktopService;
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::FakeHost;
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::token::Ledger;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";

/// Serves a `Desktop` service running its commands on `host`; a client calling as `uri`.
async fn client(host: &Arc<FakeHost>, uri: &str) -> DesktopClient<Channel> {
    let ca = TestCa::new();
    let manager = Arc::new(DesktopManager::new(host.clone(), DesktopConfig::default()));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()));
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

fn start(agent_id: &str, programs: &[&[&str]]) -> StartAgentProgramsRequest {
    let programs = programs.iter().map(|args| ProgramStart {
        args: args.iter().map(|a| (*a).to_string()).collect(),
    });
    StartAgentProgramsRequest {
        agent_id: agent_id.into(),
        programs: programs.collect(),
    }
}

#[tokio::test]
async fn every_caller_but_the_runtime_is_refused_and_nothing_starts() {
    let host = Arc::new(FakeHost::new());
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "spiffe://magnet.local/computer-runtime/x",
    ] {
        let mut other = client(&host, uri).await;
        let err = other
            .start_agent_programs(start(AGENT, &[&["web", "serve"]]))
            .await
            .unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
    }
    assert_eq!(host.lines(), Vec::<String>::new());
}

#[tokio::test]
async fn each_program_is_answered_on_its_own_and_a_bad_agent_is_refused() {
    let host = Arc::new(FakeHost::new());
    let mut runtime = client(&host, RUNTIME).await;
    let programs: &[&[&str]] = &[&["web", "serve"], &["Bad Name", "serve"]];
    let answer = runtime
        .start_agent_programs(start(AGENT, programs))
        .await
        .unwrap()
        .into_inner();
    let names: Vec<(&str, bool)> = answer
        .results
        .iter()
        .map(|r| (r.name.as_str(), r.ok))
        .collect();
    assert_eq!(names, [("web", false), ("Bad Name", false)]);
    // The default transport is tcp, where programs are refused: the start path itself answered.
    assert_eq!(answer.results[0].error, "programs need the vsock transport");
    assert_eq!(answer.results[1].error, "malformed input arguments");

    let bad = runtime.start_agent_programs(start("bad", programs)).await;
    assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
}
