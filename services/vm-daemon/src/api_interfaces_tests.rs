//! `ListInterfaces`: the listing of a directory, and the call over mTLS (only the Computer
//! Runtime gets an answer; the answer has names and nothing else).

use std::sync::Arc;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::ListInterfacesRequest;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

use super::{names_in, MAX_NAMES};
use crate::api::DesktopService;
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::FakeHost;
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::token::Ledger;

const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";

fn dir_with(names: &[&str]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for name in names {
        std::fs::create_dir(dir.path().join(name)).unwrap();
    }
    dir
}

#[test]
fn the_names_are_sorted_and_a_card_shows_up() {
    let dir = dir_with(&["lo", "eth0", "bond0"]);
    let (names, truncated) = names_in(dir.path()).unwrap();
    assert_eq!(names, ["bond0", "eth0", "lo"]);
    assert!(!truncated);
}

#[test]
fn a_directory_with_only_loopback_lists_only_it() {
    let dir = dir_with(&["lo"]);
    assert_eq!(
        names_in(dir.path()).unwrap(),
        (vec!["lo".to_string()], false)
    );
}

#[test]
fn more_than_the_most_names_are_cut_and_flagged_and_long_entries_are_not_names() {
    let many: Vec<String> = (0..MAX_NAMES + 1).map(|n| format!("v{n:03}")).collect();
    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
    let dir = dir_with(&refs);
    std::fs::create_dir(dir.path().join("a".repeat(16))).unwrap();
    let (names, truncated) = names_in(dir.path()).unwrap();
    assert_eq!((names.len(), truncated), (MAX_NAMES, true));
    assert_eq!(names[0], "v000");
}

#[test]
fn a_missing_directory_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    assert!(names_in(&dir.path().join("nope")).is_err());
}

/// Serves a `Desktop` service; returns a client that dials as `uri`.
async fn client(uri: &str) -> DesktopClient<Channel> {
    let ca = TestCa::new();
    let manager = Arc::new(DesktopManager::new(
        Arc::new(FakeHost::new()),
        DesktopConfig::default(),
    ));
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

#[tokio::test]
async fn a_caller_other_than_the_runtime_is_refused() {
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
    ] {
        let mut c = client(uri).await;
        let status = c
            .list_interfaces(ListInterfacesRequest {})
            .await
            .unwrap_err();
        assert_eq!(status.code(), Code::PermissionDenied, "{uri}");
    }
}

#[tokio::test]
async fn the_runtime_gets_the_hosts_interface_names_and_nothing_else() {
    let mut c = client(RUNTIME).await;
    let answer = c
        .list_interfaces(ListInterfacesRequest {})
        .await
        .unwrap()
        .into_inner();
    // Every machine this test runs on has a loopback interface.
    assert!(answer.names.iter().any(|n| n == "lo"), "{:?}", answer.names);
    assert!(answer.names.windows(2).all(|w| w[0] <= w[1]), "sorted");
}
