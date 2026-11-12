//! `FlushShared` behind the real mTLS listener: only the Computer Runtime gets an answer; with no
//! sync wired the answer is "sync off" with zero counts, else the sync's report.

use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{FlushSharedRequest, FlushSharedResponse};
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio::time::Instant;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::api::DesktopService;
use crate::api_flush::{budget_of, DEFAULT_FLUSH_BUDGET};
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::FakeHost;
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::sync::flush::{self, MAX_FLUSH_BUDGET, REPLY_MARGIN};
use crate::sync::{FlushHandle, FlushReport};
use crate::token::Ledger;

const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";
const DEADLINE_MS: u64 = 20_000;

async fn serve(ca: &TestCa, sync: Option<FlushHandle>) -> u16 {
    let manager = Arc::new(DesktopManager::new(
        Arc::new(FakeHost::new()),
        DesktopConfig::default(),
    ));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new())).with_sync(sync);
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

fn client(ca: &TestCa, port: u16, uri: &str) -> DesktopClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    DesktopClient::new(channel)
}

fn ask() -> FlushSharedRequest {
    FlushSharedRequest {
        deadline_ms: DEADLINE_MS,
    }
}

#[tokio::test]
async fn the_runtime_is_told_sync_is_off_with_zero_counts() {
    let ca = TestCa::new();
    let port = serve(&ca, None).await;
    let mut runtime = client(&ca, port, RUNTIME);
    let answer = runtime.flush_shared(ask()).await.unwrap().into_inner();
    assert_eq!(answer, FlushSharedResponse::default());
    assert!(!answer.sync_enabled);
}

#[tokio::test]
async fn the_runtime_gets_the_report_of_a_flush_within_its_deadline() {
    let ca = TestCa::new();
    let (handle, mut inbox) = flush::channel();
    let report = FlushReport {
        uploaded: 3,
        pending: 1,
        refused: 2,
        unattributable: 4,
        dropped: 5,
    };
    let syncer = tokio::spawn(async move {
        let request = inbox.recv().await;
        let left = request.deadline().saturating_duration_since(Instant::now());
        assert!(request.answer(Ok(report)), "the handler is still waiting");
        left
    });
    let port = serve(&ca, Some(handle)).await;
    let mut runtime = client(&ca, port, RUNTIME);
    let answer = runtime.flush_shared(ask()).await.unwrap().into_inner();
    let expected = FlushSharedResponse {
        sync_enabled: true,
        uploaded: 3,
        pending: 1,
        refused: 2,
        unattributable: 4,
        dropped: 5,
    };
    assert_eq!(answer, expected);
    let left = syncer.await.unwrap();
    assert!(
        Duration::from_millis(DEADLINE_MS).checked_sub(left) >= Some(REPLY_MARGIN),
        "{left:?}"
    );
}

#[tokio::test]
async fn a_sync_that_stopped_answers_unavailable() {
    let ca = TestCa::new();
    let (handle, inbox) = flush::channel();
    drop(inbox);
    let port = serve(&ca, Some(handle)).await;
    let mut runtime = client(&ca, port, RUNTIME);
    let err = runtime.flush_shared(ask()).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
}

#[tokio::test]
async fn every_caller_but_the_runtime_is_refused_before_any_flush() {
    let ca = TestCa::new();
    // Never answered: a flush started for a refused caller would time out, not be refused.
    let (handle, _inbox) = flush::channel();
    let port = serve(&ca, Some(handle)).await;
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "spiffe://magnet.local/computer-runtime/x",
    ] {
        let mut other = client(&ca, port, uri);
        let err = other.flush_shared(ask()).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
    }
}

#[test]
fn the_deadline_defaults_when_unset_and_is_capped() {
    assert_eq!(budget_of(0), DEFAULT_FLUSH_BUDGET);
    assert_eq!(budget_of(1_500), Duration::from_millis(1_500));
    assert_eq!(budget_of(u64::MAX), MAX_FLUSH_BUDGET);
}
