//! Key push to an in-process egress-proxy `KeyPublisher` over mTLS, then token verification.
mod common;

use std::sync::Arc;

use exec_token::{Claims, Destination, SigningKey, AUDIENCE_EGRESS_PROXY, KEY_SET_ROOT_KID};
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use policy_guard::clients::GrpcClients;
use policy_guard::token::{mint, push_once, unix_now, Keyring, LoadedKey};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use token_verify::keys::{KeyPublisher, KeyState};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::Server;

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// Starts an in-process `KeyPublisher` and returns its key state and a guard client to it.
async fn receiver(ca: &TestCa) -> (Arc<KeyState>, GrpcClients) {
    let state = Arc::new(KeyState::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/egress-proxy").server_tls())
        .unwrap()
        .add_service(KeyDistributionServer::new(KeyPublisher::new(
            state.clone(),
            "/policy-guard",
        )))
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    let guard_cfg = cfg(ca, "spiffe://magnet.local/policy-guard");
    let url = format!("https://{TEST_DNS_NAME}:{port}");
    (state, GrpcClients::connect(&url, &guard_cfg).unwrap())
}

fn ring(now: u64) -> Keyring {
    Keyring::new(vec![LoadedKey {
        signing: SigningKey::generate("kp1"),
        not_before: now - 1000,
        not_after: now + 100_000,
    }])
}

#[tokio::test]
async fn pushed_keys_verify_minted_token() {
    let ca = TestCa::new();
    let (state, clients) = receiver(&ca).await;
    let now = unix_now();
    let ring = ring(now);
    assert_eq!(push_once(&clients, &ring, None, now).await.unwrap(), 1);
    assert_eq!(state.published().signed_key_set, "");

    let claims = Claims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_EGRESS_PROXY.into(),
        sub: "a".into(),
        uid: "u".into(),
        tid: "t".into(),
        ah: "00".into(),
        bh: None,
        dst: Destination {
            scheme: "https".into(),
            host: "api.example.com".into(),
            port: 443,
            method: "GET".into(),
            path_prefix: "/".into(),
        },
        cred: "h".into(),
        iat: now,
        exp: now + 30,
        n: 1,
        rd: None,
    };
    let minted = mint(&ring, &claims, now).unwrap();
    assert_eq!(minted.kid, "kp1");
    let verified = exec_token::verify(&minted.token, &state.snapshot(), now).unwrap();
    assert_eq!(verified, claims);
}

#[tokio::test]
async fn pushed_key_set_is_signed_by_the_root_and_relayed_unchanged() {
    let ca = TestCa::new();
    let (state, clients) = receiver(&ca).await;
    let now = unix_now();
    let root = SigningKey::generate(KEY_SET_ROOT_KID);
    assert_eq!(
        push_once(&clients, &ring(now), Some(&root), now)
            .await
            .unwrap(),
        1
    );
    let published = state.published();
    let (claims, _) =
        exec_token::verify_key_set(&published.signed_key_set, &root.public_key_bytes(), now)
            .unwrap();
    let kids: Vec<_> = claims.keys.iter().map(|k| k.kid.as_str()).collect();
    assert_eq!(kids, ["kp1"]);
}
