//! The `Computer` service over a real mTLS gRPC channel (in-memory store and driver).
mod common;

use common::{Fixture, AGENT, USER};
use computer_runtime::api::ComputerService;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    EnsureRunningRequest, GetStatusRequest, ResetRequest, RestorePath, SleepRequest, VmKind,
    VmState,
};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

struct Env {
    ca: TestCa,
    port: u16,
    fixture: Fixture,
}

async fn serve() -> Env {
    let ca = TestCa::new();
    let fixture = Fixture::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(&ca, "spiffe://magnet.local/computer-runtime").server_tls())
        .unwrap()
        .add_service(ComputerService::new(fixture.lifecycle.clone()).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    Env { ca, port, fixture }
}

impl Env {
    fn client(&self, uri: &str) -> ComputerClient<Channel> {
        let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{}", self.port))
            .unwrap()
            .tls_config(cfg(&self.ca, uri).client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy();
        ComputerClient::new(channel)
    }
}

fn ensure(kind: VmKind, agent: &str) -> EnsureRunningRequest {
    EnsureRunningRequest {
        user_id: USER.into(),
        agent_id: agent.into(),
        kind: kind as i32,
    }
}

#[tokio::test]
async fn platform_api_and_agent_runtime_drive_the_lifecycle() {
    let env = serve().await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let mut rt = env.client("spiffe://magnet.local/agent-runtime");

    let ensured = api
        .ensure_running(ensure(VmKind::Shared, ""))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(ensured.state, VmState::Running as i32);
    assert_eq!(ensured.eta_seconds, 0);
    assert_eq!(ensured.version, 2);

    let status_req = GetStatusRequest {
        user_id: USER.into(),
        agent_id: String::new(),
        kind: VmKind::Shared as i32,
    };
    let status = rt
        .get_status(status_req.clone())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(status.vm_id, ensured.vm_id);
    assert_eq!(status.kind, VmKind::Shared as i32);
    assert_eq!(status.restore_path, RestorePath::None as i32);
    assert!(!status.shared_enabled);

    let slept = rt
        .sleep(SleepRequest {
            user_id: USER.into(),
            agent_id: String::new(),
            kind: VmKind::Shared as i32,
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(slept.state, VmState::Paused as i32);
    let status = api
        .get_status(status_req.clone())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(status.restore_path, RestorePath::Resume as i32);
    assert!(status.eta_seconds > 0);

    let reset = api
        .reset(ResetRequest {
            user_id: USER.into(),
            agent_id: String::new(),
            kind: VmKind::Shared as i32,
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(reset.state, VmState::Running as i32);
    assert_eq!(env.fixture.driver.count("reset"), 1);
}

#[tokio::test]
async fn eta_follows_the_restore_path() {
    let env = serve().await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let req = GetStatusRequest {
        user_id: USER.into(),
        agent_id: String::new(),
        kind: VmKind::Shared as i32,
    };
    let sleep = SleepRequest {
        user_id: USER.into(),
        agent_id: String::new(),
        kind: VmKind::Shared as i32,
    };
    api.ensure_running(ensure(VmKind::Shared, ""))
        .await
        .unwrap();
    api.sleep(sleep.clone()).await.unwrap();
    let paused = api.get_status(req.clone()).await.unwrap().into_inner();
    api.sleep(sleep).await.unwrap();
    let hibernated = api.get_status(req).await.unwrap().into_inner();
    assert_eq!(hibernated.restore_path, RestorePath::Restore as i32);
    assert!(hibernated.eta_seconds > paused.eta_seconds);
}

#[tokio::test]
async fn other_callers_get_permission_denied_on_every_rpc() {
    let env = serve().await;
    for uri in [
        "spiffe://magnet.local/egress-proxy",
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let mut c = env.client(uri);
        let key = (USER.to_string(), String::new(), VmKind::Shared as i32);
        let codes = [
            c.ensure_running(ensure(VmKind::Shared, ""))
                .await
                .unwrap_err()
                .code(),
            c.get_status(GetStatusRequest {
                user_id: key.0.clone(),
                agent_id: key.1.clone(),
                kind: key.2,
            })
            .await
            .unwrap_err()
            .code(),
            c.sleep(SleepRequest {
                user_id: key.0.clone(),
                agent_id: key.1.clone(),
                kind: key.2,
            })
            .await
            .unwrap_err()
            .code(),
            c.reset(ResetRequest {
                user_id: key.0,
                agent_id: key.1,
                kind: key.2,
            })
            .await
            .unwrap_err()
            .code(),
        ];
        assert_eq!(codes, [Code::PermissionDenied; 4], "{uri}");
    }
    assert_eq!(env.fixture.store.rows(), vec![]);
    assert_eq!(env.fixture.driver.calls().len(), 0);
}

#[tokio::test]
async fn errors_map_to_grpc_codes() {
    let env = serve().await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let missing = api
        .get_status(GetStatusRequest {
            user_id: USER.into(),
            agent_id: String::new(),
            kind: VmKind::Shared as i32,
        })
        .await
        .unwrap_err();
    assert_eq!(missing.code(), Code::NotFound);

    let bad = api
        .ensure_running(ensure(VmKind::Isolated, ""))
        .await
        .unwrap_err();
    assert_eq!(bad.code(), Code::InvalidArgument);

    let not_owned = api
        .ensure_running(ensure(VmKind::Isolated, "01ARZ3NDEKTSV4RRFFQ69G5FAX"))
        .await
        .unwrap_err();
    assert_eq!(not_owned.code(), Code::PermissionDenied);

    api.ensure_running(ensure(VmKind::Isolated, AGENT))
        .await
        .unwrap();
    api.sleep(SleepRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        kind: VmKind::Isolated as i32,
    })
    .await
    .unwrap();
    api.sleep(SleepRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        kind: VmKind::Isolated as i32,
    })
    .await
    .unwrap();
    let illegal = api
        .sleep(SleepRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
            kind: VmKind::Isolated as i32,
        })
        .await
        .unwrap_err();
    assert_eq!(illegal.code(), Code::FailedPrecondition);
}
