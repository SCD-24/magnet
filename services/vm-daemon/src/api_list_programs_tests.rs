//! `ListAgentPrograms` behind the real mTLS listener: what it answers, and that only the Computer
//! Runtime gets an answer.

use std::sync::Arc;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::ListAgentProgramsRequest;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint, Server};

use super::DesktopService;
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::FakeHost;
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::token::Ledger;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const LIST: &str = "systemctl list-units --all --plain --no-legend magnet-prog-";
const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";

fn unit(sub: &str) -> String {
    named_unit("web", sub)
}

fn named_unit(name: &str, sub: &str) -> String {
    let id = AGENT.to_ascii_lowercase();
    format!("magnet-prog-{id}-0123456789abcdef-{name}.service loaded active {sub} program {name}\n")
}

async fn serve(ca: &TestCa, host: &Arc<FakeHost>) -> u16 {
    let manager = Arc::new(DesktopManager::new(host.clone(), DesktopConfig::default()));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

fn client(port: u16, tls: ClientTlsConfig) -> DesktopClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(tls)
        .unwrap()
        .connect_lazy();
    DesktopClient::new(channel)
}

fn ask(agent_id: &str) -> ListAgentProgramsRequest {
    ListAgentProgramsRequest {
        agent_id: agent_id.into(),
    }
}

#[tokio::test]
async fn the_runtime_learns_whether_a_program_runs_and_nothing_is_stopped() {
    let (ca, host) = (TestCa::new(), Arc::new(FakeHost::new()));
    let port = serve(&ca, &host).await;
    let mut runtime = client(port, cfg(&ca, RUNTIME).client_tls(TEST_DNS_NAME));
    host.reply(LIST, 0, &unit("running"));
    let answer = runtime.list_agent_programs(ask(AGENT)).await.unwrap();
    assert!(answer.into_inner().running);
    host.reply(LIST, 0, &unit("exited"));
    let answer = runtime.list_agent_programs(ask(AGENT)).await.unwrap();
    assert!(!answer.into_inner().running);
    let bad = runtime.list_agent_programs(ask("bad")).await.unwrap_err();
    assert_eq!(bad.code(), tonic::Code::InvalidArgument);
    let lines = host.lines();
    assert!(lines.iter().all(|l| l.starts_with(LIST)), "{lines:?}");
}

#[tokio::test]
async fn running_names_lists_exactly_the_running_programs() {
    let (ca, host) = (TestCa::new(), Arc::new(FakeHost::new()));
    let port = serve(&ca, &host).await;
    let mut runtime = client(port, cfg(&ca, RUNTIME).client_tls(TEST_DNS_NAME));
    let units = [
        named_unit("web", "running"),
        named_unit("api", "running"),
        named_unit("done", "exited"),
    ]
    .concat();
    host.reply(LIST, 0, &units);
    let mut answer = runtime
        .list_agent_programs(ask(AGENT))
        .await
        .unwrap()
        .into_inner();
    answer.running_names.sort();
    assert!(answer.running);
    assert_eq!(answer.running_names, ["api", "web"]);
    host.reply(LIST, 0, &named_unit("done", "exited"));
    let answer = runtime
        .list_agent_programs(ask(AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(!answer.running);
    assert_eq!(answer.running_names, Vec::<String>::new());
}

#[tokio::test]
async fn every_caller_but_the_runtime_is_refused() {
    let (ca, host) = (TestCa::new(), Arc::new(FakeHost::new()));
    let port = serve(&ca, &host).await;
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "spiffe://magnet.local/computer-runtime/x",
    ] {
        let mut other = client(port, cfg(&ca, uri).client_tls(TEST_DNS_NAME));
        let err = other.list_agent_programs(ask(AGENT)).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
    }
    // A local process in the guest trusts the CA at best, but holds no client certificate: the
    // listener ends the handshake before any handler runs.
    let anonymous = ClientTlsConfig::new()
        .ca_certificate(Certificate::from_pem(ca.ca_pem()))
        .domain_name(TEST_DNS_NAME);
    let mut local = client(port, anonymous);
    assert!(local.list_agent_programs(ask(AGENT)).await.is_err());
    assert_eq!(host.lines(), Vec::<String>::new());
}
