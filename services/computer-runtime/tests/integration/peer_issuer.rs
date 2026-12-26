use super::common;

use std::sync::Arc;

use common::Fixture;
use computer_runtime::api::ComputerService;
use computer_runtime::peer_issuer::{server, PeerIssuer, PEER_ISSUER_NOT_ALLOWED};
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::GetSharedComputerRequest;
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use guard_proto::guard::v1::KeySet;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TestSvid, TEST_DNS_NAME};
use token_verify::keys::{KeyPublisher, KeyState};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint};
use tonic::{Code, Status};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OWN_URI: &str = "spiffe://magnet.local/computer-runtime";
const API_URI: &str = "spiffe://magnet.local/platform-api";
const GUARD_URI: &str = "spiffe://magnet.local/policy-guard";
const VM_URI: &str = "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX";

struct Served {
    root: TestCa,
    vm_issuer: TestCa,
    port: u16,
}

impl Served {
    async fn start() -> Self {
        let root = TestCa::new();
        let vm_issuer = root.intermediate("vm-issuer");
        let own = root.issue(OWN_URI);
        let tls = MtlsConfig::from_pems(own.cert_pem, own.key_pem, root.ca_pem());
        let peers = PeerIssuer::from_pem(&vm_issuer.ca_pem(), tls.cert_pem()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let fixture = Fixture::new();
        let keys = Arc::new(KeyState::new());
        let serving = server(&tls, peers)
            .unwrap()
            .add_service(ComputerService::new(fixture.lifecycle.clone()).into_server())
            .add_service(KeyDistributionServer::new(KeyPublisher::new(
                keys,
                "/policy-guard",
            )))
            .serve_with_incoming(TcpListenerStream::new(listener));
        tokio::spawn(serving);
        Self {
            root,
            vm_issuer,
            port,
        }
    }

    fn channel(&self, svid: TestSvid) -> Channel {
        let tls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, self.root.ca_pem());
        Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{}", self.port))
            .unwrap()
            .tls_config(tls.client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy()
    }

    async fn answers(&self, issuer: &TestCa, uri: &str) -> [Result<(), Status>; 2] {
        self.answers_to(issuer.issue(uri)).await
    }

    async fn answers_to(&self, svid: TestSvid) -> [Result<(), Status>; 2] {
        let channel = self.channel(svid);
        let request = GetSharedComputerRequest {
            user_id: USER.to_owned(),
        };
        let computer = ComputerClient::new(channel.clone())
            .get_shared_computer(request)
            .await;
        let keys = KeyDistributionClient::new(channel)
            .publish_keys(KeySet::default())
            .await;
        [computer.map(|_| ()), keys.map(|_| ())]
    }
}

fn assert_issuer_refused(answers: [Result<(), Status>; 2], case: &str) {
    for answer in answers {
        let status = answer.expect_err(case);
        assert_eq!(status.code(), Code::Unauthenticated, "{case}");
        assert_eq!(status.message(), PEER_ISSUER_NOT_ALLOWED, "{case}");
    }
}

#[tokio::test]
async fn a_vm_from_the_vm_issuer_reaches_the_workload_checks() {
    let served = Served::start().await;
    for answer in served.answers(&served.vm_issuer, VM_URI).await {
        assert_eq!(answer.unwrap_err().code(), Code::PermissionDenied);
    }
}

#[tokio::test]
async fn a_vm_from_the_service_root_is_refused_by_both_services() {
    let served = Served::start().await;
    assert_issuer_refused(served.answers(&served.root, VM_URI).await, "root");
}

#[tokio::test]
async fn a_root_signed_leaf_with_the_vm_issuer_appended_is_refused_by_both_services() {
    let served = Served::start().await;
    for uri in [VM_URI, API_URI] {
        let mut svid = served.root.issue(uri);
        svid.cert_pem.push_str(&served.vm_issuer.ca_pem());
        assert_issuer_refused(served.answers_to(svid).await, uri);
    }
}

#[tokio::test]
async fn a_service_from_the_vm_issuer_is_refused_by_both_services() {
    let served = Served::start().await;
    for uri in [
        API_URI,
        GUARD_URI,
        "spiffe://magnet.local/agent-worker",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        assert_issuer_refused(served.answers(&served.vm_issuer, uri).await, uri);
    }
}

#[tokio::test]
async fn a_service_from_the_service_root_works_as_before() {
    let served = Served::start().await;
    let [computer, keys] = served.answers(&served.root, API_URI).await;
    assert!(computer.is_ok(), "{computer:?}");
    assert_eq!(keys.unwrap_err().code(), Code::PermissionDenied);
    let [computer, keys] = served.answers(&served.root, GUARD_URI).await;
    assert_eq!(computer.unwrap_err().code(), Code::PermissionDenied);
    assert!(keys.is_ok(), "{keys:?}");
}
