//! `KeyDistribution` hosted next to `Computer` over real mTLS: only the Policy Guard may publish.
mod common;

use std::sync::Arc;

use common::Fixture;
use computer_runtime::api::ComputerService;
use exec_token::SigningKey;
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use guard_proto::guard::v1::{KeySet, PublicKey};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use token_verify::keys::{KeyPublisher, KeyState};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

const GUARD_URI: &str = "spiffe://magnet.local/policy-guard";
const WORKER_URI: &str = "spiffe://magnet.local/agent-worker";
const FAR_FUTURE: i64 = 4_000_000_000;

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

async fn serve(ca: &TestCa) -> (u16, Arc<KeyState>) {
    let fixture = Fixture::new();
    let keys = Arc::new(KeyState::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/computer-runtime").server_tls())
        .unwrap()
        .add_service(
            ComputerService::new(fixture.lifecycle.clone())
                .with_keys(keys.clone())
                .into_server(),
        )
        .add_service(KeyDistributionServer::new(KeyPublisher::new(
            keys.clone(),
            "/policy-guard",
        )))
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    (port, keys)
}

fn client(ca: &TestCa, uri: &str, port: u16) -> KeyDistributionClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    KeyDistributionClient::new(channel)
}

fn key_set() -> KeySet {
    let key = SigningKey::generate("k1");
    let mut public = PublicKey {
        kid: "k1".into(),
        ed25519: key.public_key_bytes().to_vec(),
        ..Default::default()
    };
    public
        .not_after
        .get_or_insert_with(Default::default)
        .seconds = FAR_FUTURE;
    KeySet {
        keys: vec![public],
        ..Default::default()
    }
}

#[tokio::test]
async fn guard_publishes_and_state_fills() {
    let ca = TestCa::new();
    let (port, keys) = serve(&ca).await;
    assert!(keys.is_empty());
    let res = client(&ca, GUARD_URI, port)
        .publish_keys(key_set())
        .await
        .unwrap();
    assert_eq!(res.into_inner().accepted, 1);
    assert!(!keys.is_empty());
    assert_eq!(keys.published().keys.len(), 1);
}

#[tokio::test]
async fn agent_worker_denied_and_state_stays_empty() {
    let ca = TestCa::new();
    let (port, keys) = serve(&ca).await;
    let err = client(&ca, WORKER_URI, port)
        .publish_keys(key_set())
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert!(keys.is_empty());
}
