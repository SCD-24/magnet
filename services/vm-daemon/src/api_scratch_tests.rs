//! `ClearTaskScratch` over mTLS: only the Computer Runtime gets past the caller check, ids are
//! checked, and a home the walk refuses is answered `scratch_refused`. The walk itself is tested
//! in `sync/safe_fs/list/remove_tree_tests.rs`.

use std::fs;
use std::path::Path;
use std::sync::Arc;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::ClearTaskScratchRequest;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

use super::SCRATCH_REFUSED;
use crate::api::DesktopService;
use crate::desktop::{user_name, DesktopConfig, DesktopManager};
use crate::host::FakeHost;
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::token::Ledger;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";

/// Serves a `Desktop` service whose homes live under `home_root`; returns a client of `uri`.
async fn client(home_root: &Path, uri: &str) -> DesktopClient<Channel> {
    let ca = TestCa::new();
    let config = DesktopConfig {
        home_root: home_root.to_str().unwrap().into(),
        ..DesktopConfig::default()
    };
    let manager = Arc::new(DesktopManager::new(Arc::new(FakeHost::new()), config));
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

fn request(agent_id: &str, task_id: &str) -> ClearTaskScratchRequest {
    ClearTaskScratchRequest {
        agent_id: agent_id.into(),
        task_id: task_id.into(),
    }
}

/// A home root with the agent's `~/scratch/<TASK>`, owned by the test's own (non-agent) uid;
/// returns it and the task folder.
fn home_with_task() -> (tempfile::TempDir, std::path::PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let user = user_name(&AGENT.to_ascii_lowercase());
    let task = root.path().join(user).join("scratch").join(TASK);
    fs::create_dir_all(&task).unwrap();
    (root, task)
}

#[tokio::test]
async fn a_caller_other_than_the_runtime_is_refused_and_nothing_is_removed() {
    let (root, task) = home_with_task();
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
    ] {
        let mut c = client(root.path(), uri).await;
        let status = c
            .clear_task_scratch(request(AGENT, TASK))
            .await
            .unwrap_err();
        assert_eq!(status.code(), Code::PermissionDenied, "{uri}");
    }
    assert!(task.is_dir());
}

#[tokio::test]
async fn ids_that_are_not_ulids_are_invalid_arguments() {
    let (root, task) = home_with_task();
    let mut c = client(root.path(), RUNTIME).await;
    let lower = TASK.to_ascii_lowercase();
    for (agent, task_id) in [
        (AGENT, "../scratch"),
        (AGENT, lower.as_str()),
        (AGENT, ""),
        (AGENT, "01ARZ3NDEKTSV4RRFFQ69G5FA/"),
        ("../agent", TASK),
    ] {
        let status = c.clear_task_scratch(request(agent, task_id)).await;
        assert_eq!(
            status.unwrap_err().code(),
            Code::InvalidArgument,
            "{task_id}"
        );
    }
    assert!(task.is_dir());
}

#[tokio::test]
async fn a_missing_home_has_nothing_to_remove() {
    let root = tempfile::tempdir().unwrap();
    let mut c = client(root.path(), RUNTIME).await;
    let answer = c.clear_task_scratch(request(AGENT, TASK)).await.unwrap();
    assert!(!answer.into_inner().removed);
}

#[tokio::test]
async fn a_home_not_owned_by_an_agent_uid_is_refused_and_kept() {
    let (root, task) = home_with_task();
    let mut c = client(root.path(), RUNTIME).await;
    let status = c
        .clear_task_scratch(request(AGENT, TASK))
        .await
        .unwrap_err();
    assert_eq!(
        (status.code(), status.message()),
        (Code::FailedPrecondition, SCRATCH_REFUSED)
    );
    assert!(task.is_dir());
}
