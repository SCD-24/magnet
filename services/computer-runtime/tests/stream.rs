//! `Computer.OpenStream` over a real mTLS gRPC channel, against the fake desktop driver.
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{Fixture, AGENT, IMAGE, USER};
use computer_runtime::api::ComputerService;
use computer_runtime::desktop::{FakeDesktopDriver, FAKE_RFB_BANNER};
use computer_runtime::lifecycle::Lifecycle;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    ControlLock, EnsureRunningRequest, GetStatusRequest, OpenStreamRequest, SleepRequest,
};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio::sync::mpsc;
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

struct Env {
    client: ComputerClient<Channel>,
    desktops: Arc<FakeDesktopDriver>,
}

async fn serve() -> Env {
    let ca = TestCa::new();
    let f = Fixture::new();
    let desktops = Arc::new(FakeDesktopDriver::new());
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            IMAGE.into(),
        )
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone()),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(
        Server::builder()
            .tls_config(cfg(&ca, "spiffe://magnet.local/computer-runtime").server_tls())
            .unwrap()
            .add_service(ComputerService::new(lifecycle).into_server())
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(&ca, "spiffe://magnet.local/platform-api").client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    Env {
        client: ComputerClient::new(channel),
        desktops,
    }
}

fn open(agent: &str) -> OpenStreamRequest {
    OpenStreamRequest {
        user_id: USER.into(),
        agent_id: agent.into(),
        data: Vec::new(),
        control_token: String::new(),
    }
}

async fn ensure(env: &mut Env) {
    env.client
        .ensure_running(EnsureRunningRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn the_desktop_banner_arrives_and_client_bytes_reach_the_desktop() {
    let mut env = serve().await;
    ensure(&mut env).await;
    let (tx, rx) = mpsc::channel(4);
    tx.send(open(AGENT)).await.unwrap();
    let mut inbound = env
        .client
        .open_stream(ReceiverStream::new(rx))
        .await
        .unwrap()
        .into_inner();
    let banner = inbound.message().await.unwrap().unwrap();
    assert_eq!(banner.data, FAKE_RFB_BANNER);

    tx.send(OpenStreamRequest {
        data: b"RFB 003.008\n".to_vec(),
        ..OpenStreamRequest::default()
    })
    .await
    .unwrap();
    for _ in 0..50 {
        if env.desktops.received() == b"RFB 003.008\n" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(env.desktops.received(), b"RFB 003.008\n");
    assert!(env.desktops.calls().iter().any(|c| c.op == "open_stream"));

    drop(tx);
    let end = tokio::time::timeout(Duration::from_secs(2), inbound.message()).await;
    assert!(matches!(end, Ok(Ok(None))), "stream must end: {end:?}");
}

#[tokio::test]
async fn a_sleeping_or_missing_vm_cannot_be_streamed() {
    let mut env = serve().await;
    let (tx, rx) = mpsc::channel(1);
    tx.send(open(AGENT)).await.unwrap();
    let err = env
        .client
        .open_stream(ReceiverStream::new(rx))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::NotFound);

    ensure(&mut env).await;
    env.client
        .sleep(SleepRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
        })
        .await
        .unwrap();
    let (tx, rx) = mpsc::channel(1);
    tx.send(open(AGENT)).await.unwrap();
    let err = env
        .client
        .open_stream(ReceiverStream::new(rx))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    // Only the sleep's filesystem sync reached the daemon.
    let ops: Vec<_> = env.desktops.calls().iter().map(|c| c.op).collect();
    assert_eq!(ops, ["sync_filesystems"]);
}

#[tokio::test]
async fn a_bad_first_message_is_invalid_argument() {
    let mut env = serve().await;
    let (tx, rx) = mpsc::channel(1);
    tx.send(open("nope")).await.unwrap();
    let err = env
        .client
        .open_stream(ReceiverStream::new(rx))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);

    let (tx, rx) = mpsc::channel::<OpenStreamRequest>(1);
    drop(tx);
    let err = env
        .client
        .open_stream(ReceiverStream::new(rx))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
}

#[tokio::test]
async fn status_reports_the_agent_lock() {
    let mut env = serve().await;
    ensure(&mut env).await;
    let status = env
        .client
        .get_status(GetStatusRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(status.lock, ControlLock::Agent as i32);
    assert_eq!(status.lock_version, 0);
}
