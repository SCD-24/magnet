//! The `Computer` service over a real mTLS gRPC channel (in-memory store and driver).
mod common;

use common::{Fixture, AGENT, USER};
use computer_runtime::api::ComputerService;
use computer_runtime::machine::VmKind as RowKind;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    ComputerSettings, EnsureRunningRequest, ExecuteComputerActionRequest, ExecuteFileActionRequest,
    GetComputerSettingsRequest, GetStatusRequest, ResetRequest, RestorePath, SleepRequest,
    UpdateComputerSettingsRequest, VmKind, VmState,
};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

/// A second agent of `USER`.
const AGENT2: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
/// Another user, and an agent that user owns.
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";
/// An agent nobody owns.
const STRANGER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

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
    fixture.store.add_agent(USER, AGENT2);
    fixture.store.add_agent(OTHER_USER, OTHER_AGENT);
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

    fn api(&self) -> ComputerClient<Channel> {
        self.client("spiffe://magnet.local/platform-api")
    }
}

fn ensure(user: &str, agent: &str) -> EnsureRunningRequest {
    EnsureRunningRequest {
        user_id: user.into(),
        agent_id: agent.into(),
    }
}

fn status(user: &str, agent: &str) -> GetStatusRequest {
    GetStatusRequest {
        user_id: user.into(),
        agent_id: agent.into(),
    }
}

fn sleep(agent: &str) -> SleepRequest {
    SleepRequest {
        user_id: USER.into(),
        agent_id: agent.into(),
    }
}

fn update(
    user: &str,
    agent: &str,
    (isolated, shared_enabled): (bool, bool),
    expected_version: i32,
) -> UpdateComputerSettingsRequest {
    UpdateComputerSettingsRequest {
        user_id: user.into(),
        agent_id: agent.into(),
        isolated,
        shared_enabled,
        expected_version,
    }
}

fn get_settings(user: &str, agent: &str) -> GetComputerSettingsRequest {
    GetComputerSettingsRequest {
        user_id: user.into(),
        agent_id: agent.into(),
    }
}

#[tokio::test]
async fn platform_api_and_agent_runtime_drive_the_lifecycle() {
    let env = serve().await;
    let mut api = env.api();
    let mut rt = env.client("spiffe://magnet.local/agent-runtime");

    let ensured = api
        .ensure_running(ensure(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(ensured.state, VmState::Running as i32);
    assert_eq!(ensured.eta_seconds, 0);
    assert_eq!(ensured.version, 2);

    let st = rt
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.vm_id, ensured.vm_id);
    assert_eq!(st.kind, VmKind::Shared as i32);
    assert_eq!(st.restore_path, RestorePath::None as i32);
    assert!(st.shared_enabled, "a shared VM always has /shared");

    let slept = rt.sleep(sleep(AGENT)).await.unwrap().into_inner();
    assert_eq!(slept.state, VmState::Paused as i32);
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.restore_path, RestorePath::Resume as i32);
    assert!(st.eta_seconds > 0);

    let reset = api
        .reset(ResetRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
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
    let mut api = env.api();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    api.sleep(sleep(AGENT)).await.unwrap();
    let paused = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    api.sleep(sleep(AGENT)).await.unwrap();
    let hibernated = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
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
        let codes = [
            c.ensure_running(ensure(USER, AGENT))
                .await
                .unwrap_err()
                .code(),
            c.get_status(status(USER, AGENT)).await.unwrap_err().code(),
            c.sleep(sleep(AGENT)).await.unwrap_err().code(),
            c.reset(ResetRequest {
                user_id: USER.into(),
                agent_id: AGENT.into(),
            })
            .await
            .unwrap_err()
            .code(),
            c.get_computer_settings(get_settings(USER, AGENT))
                .await
                .unwrap_err()
                .code(),
            c.update_computer_settings(update(USER, AGENT, (true, false), 0))
                .await
                .unwrap_err()
                .code(),
        ];
        assert_eq!(codes, [Code::PermissionDenied; 6], "{uri}");
    }
    assert_eq!(env.fixture.store.rows(), vec![]);
    assert_eq!(env.fixture.store.settings_events(), vec![]);
    assert_eq!(env.fixture.driver.calls().len(), 0);
}

#[tokio::test]
async fn errors_map_to_grpc_codes() {
    let env = serve().await;
    let mut api = env.api();
    let missing = api.get_status(status(USER, AGENT)).await.unwrap_err();
    assert_eq!(missing.code(), Code::NotFound);

    for bad in [
        ensure(USER, ""),
        ensure(USER, "nope"),
        ensure("nope", AGENT),
    ] {
        let err = api.ensure_running(bad).await.unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument);
    }
    let err = api
        .get_computer_settings(get_settings(USER, ""))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let err = api
        .update_computer_settings(update(USER, AGENT, (true, false), -1))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);

    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    api.sleep(sleep(AGENT)).await.unwrap();
    api.sleep(sleep(AGENT)).await.unwrap();
    let illegal = api.sleep(sleep(AGENT)).await.unwrap_err();
    assert_eq!(illegal.code(), Code::FailedPrecondition);
}

#[tokio::test]
async fn an_agent_that_never_saved_settings_gets_the_users_shared_vm() {
    let env = serve().await;
    let mut api = env.api();
    let defaults = api
        .get_computer_settings(get_settings(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        defaults,
        ComputerSettings {
            isolated: false,
            shared_enabled: false,
            version: 0
        }
    );
    let a = api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let b = api.ensure_running(ensure(USER, AGENT2)).await.unwrap();
    assert_eq!(a.into_inner().vm_id, b.into_inner().vm_id, "one shared VM");
    let rows = env.fixture.store.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].kind, rows[0].agent_id.clone()),
        (RowKind::Shared, None)
    );
    let st = api
        .get_status(status(USER, AGENT2))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.kind, VmKind::Shared as i32);
    assert_eq!(st.agent_id, "");
}

#[tokio::test]
async fn isolated_settings_place_the_agent_in_a_vm_of_its_own() {
    let env = serve().await;
    let mut api = env.api();
    let saved = api
        .update_computer_settings(update(USER, AGENT, (true, false), 0))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (saved.isolated, saved.shared_enabled, saved.version),
        (true, false, 1)
    );
    let iso = api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let shared = api.ensure_running(ensure(USER, AGENT2)).await.unwrap();
    assert_ne!(iso.into_inner().vm_id, shared.into_inner().vm_id);

    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.kind, VmKind::Isolated as i32);
    assert_eq!(st.agent_id, AGENT);
    assert!(
        !st.shared_enabled,
        "an isolated VM has no /shared by default"
    );
    assert_eq!(env.fixture.store.rows().len(), 2);
}

#[tokio::test]
async fn an_isolated_vm_has_shared_only_while_the_settings_say_so() {
    let env = serve().await;
    let mut api = env.api();
    api.update_computer_settings(update(USER, AGENT, (true, true), 0))
        .await
        .unwrap();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(st.shared_enabled);

    // Turning it off is honoured at once, without a wake.
    api.update_computer_settings(update(USER, AGENT, (true, false), 1))
        .await
        .unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(!st.shared_enabled, "live setting, no wake needed");
    api.sleep(sleep(AGENT)).await.unwrap();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.kind, VmKind::Isolated as i32);
    assert!(!st.shared_enabled, "applied on wake");
}

#[tokio::test]
async fn saving_settings_is_versioned_and_audited() {
    let env = serve().await;
    let mut api = env.api();
    let first = api
        .update_computer_settings(update(USER, AGENT, (true, false), 0))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(first.version, 1);
    for stale in [0, 2] {
        let err = api
            .update_computer_settings(update(USER, AGENT, (false, false), stale))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::Aborted, "expected_version {stale}");
        assert_eq!(err.message(), "version_conflict");
    }
    let current = api
        .get_computer_settings(get_settings(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(current, first, "a refused save changes nothing");
    let second = api
        .update_computer_settings(update(USER, AGENT, (false, true), 1))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (second.isolated, second.shared_enabled, second.version),
        (false, true, 2)
    );

    let events = env.fixture.store.settings_events();
    assert_eq!(events.len(), 2, "one event per saved change");
    assert_eq!(events[1].agent_id, AGENT);
    assert_eq!(events[1].settings.version, 2);
}

#[tokio::test]
async fn callers_cannot_override_or_borrow_placement() {
    let env = serve().await;
    let mut api = env.api();
    // A user cannot save settings for an agent they do not own...
    for (user, agent) in [(USER, STRANGER), (USER, OTHER_AGENT), (OTHER_USER, AGENT)] {
        let err = api
            .update_computer_settings(update(user, agent, (true, true), 0))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{user} {agent}");
    }
    assert_eq!(env.fixture.store.settings_events(), vec![]);

    // ...so another user's isolated agent cannot pull this user's desktop out of the shared VM.
    api.update_computer_settings(update(OTHER_USER, OTHER_AGENT, (true, true), 0))
        .await
        .unwrap();
    let borrowed = api
        .get_computer_settings(get_settings(USER, OTHER_AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(!borrowed.isolated, "settings are scoped to the user");
    api.ensure_running(ensure(USER, OTHER_AGENT)).await.unwrap();
    let rows = env.fixture.store.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].user_id.as_str(), rows[0].kind),
        (USER, RowKind::Shared)
    );
}

fn execute(user: &str, agent: &str) -> ExecuteComputerActionRequest {
    ExecuteComputerActionRequest {
        decision_id: "01ARZ3NDEKTSV4RRFFQ69G5FC0".into(),
        request_id: "01ARZ3NDEKTSV4RRFFQ69G5FC1".into(),
        task_id: "01ARZ3NDEKTSV4RRFFQ69G5FC2".into(),
        user_id: user.into(),
        agent_id: agent.into(),
        tool_ref: "computer@1:click".into(),
        arguments: br#"{"button":"1"}"#.to_vec(),
        destination: String::new(),
        credential_handle: String::new(),
    }
}

#[tokio::test]
async fn only_the_agent_worker_may_execute_actions() {
    let env = serve().await;
    for caller in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/policy-guard",
    ] {
        let err = env
            .client(caller)
            .execute_computer_action(execute(USER, AGENT))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{caller}");
    }
    // The agent worker passes the caller check (this fixture has no action store configured).
    let err = env
        .client("spiffe://magnet.local/agent-worker")
        .execute_computer_action(execute(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    // ...and may call nothing else.
    let err = env
        .client("spiffe://magnet.local/agent-worker")
        .get_status(status(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
}

fn execute_file(user: &str, agent: &str) -> ExecuteFileActionRequest {
    ExecuteFileActionRequest {
        decision_id: "01ARZ3NDEKTSV4RRFFQ69G5FC0".into(),
        request_id: "01ARZ3NDEKTSV4RRFFQ69G5FC1".into(),
        task_id: "01ARZ3NDEKTSV4RRFFQ69G5FC2".into(),
        user_id: user.into(),
        agent_id: agent.into(),
        tool_ref: "files@1:read".into(),
        arguments: br#"{"path":"notes.md"}"#.to_vec(),
        destination: "internal:files".into(),
        credential_handle: String::new(),
    }
}

#[tokio::test]
async fn only_the_agent_worker_may_execute_file_actions() {
    let env = serve().await;
    for caller in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let err = env
            .client(caller)
            .execute_file_action(execute_file(USER, AGENT))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{caller}");
    }
    // The agent worker passes the caller check (this fixture has no file store configured).
    let mut worker = env.client("spiffe://magnet.local/agent-worker");
    let err = worker
        .execute_file_action(execute_file(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "files_unavailable");
    // Malformed requests are rejected before any lookup; computer tools are not file tools.
    let mut bad = execute_file(USER, AGENT);
    bad.decision_id = "nope".into();
    let err = worker.execute_file_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute_file(USER, AGENT);
    bad.tool_ref = "computer@1:click".into();
    let err = worker.execute_file_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute_file(USER, AGENT);
    bad.arguments = br#"{"path":"a","mode":"w"}"#.to_vec();
    let err = worker.execute_file_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
}

#[tokio::test]
async fn malformed_execute_requests_are_rejected_before_any_lookup() {
    let env = serve().await;
    let mut worker = env.client("spiffe://magnet.local/agent-worker");
    let mut bad = execute(USER, AGENT);
    bad.decision_id = "nope".into();
    let err = worker.execute_computer_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute(USER, AGENT);
    bad.arguments = br#"{ "button": "1" }"#.to_vec();
    let err = worker.execute_computer_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute(USER, AGENT);
    bad.tool_ref = "computer@1:format_disk".into();
    let err = worker.execute_computer_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
}
