//! Unit tests for the root-signed key trust and its `KeyDistribution` service.

use std::path::Path;
use std::sync::Arc;

use exec_token::{
    mint_action, mint_key_set, verify_action, ActionClaims, KeySet, KeySetClaims, PublishedKey,
    SigningKey, AUDIENCE_AGENT_COMPUTER, AUDIENCE_KEY_SET, CLOCK_SKEW_SECS, KEY_SET_ROOT_KID,
};
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::{KeySet as ProtoKeySet, PublicKey};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

use crate::keys::{load_root, RootedKeyPublisher, TrustedKeys};

const NOW: u64 = 1_000_000;

pub(crate) fn root() -> SigningKey {
    SigningKey::generate(KEY_SET_ROOT_KID)
}

pub(crate) fn published(key: &SigningKey, naf: u64) -> PublishedKey {
    PublishedKey {
        kid: key.kid.clone(),
        ed25519: hex::encode(key.public_key_bytes()),
        nbf: 0,
        naf,
    }
}

fn signed_at(root: &SigningKey, iat: u64, keys: &[&SigningKey]) -> String {
    let claims = KeySetClaims {
        iss: "policy-guard".into(),
        aud: AUDIENCE_KEY_SET.into(),
        iat,
        exp: iat + 600,
        keys: keys.iter().map(|k| published(k, NOW + 3600)).collect(),
    };
    mint_key_set(root, &claims).unwrap()
}

fn signed(root: &SigningKey, keys: &[&SigningKey]) -> String {
    signed_at(root, NOW, keys)
}

fn trusting(root: &SigningKey) -> TrustedKeys {
    TrustedKeys::new(Some(root.public_key_bytes()))
}

fn action(key: &SigningKey) -> String {
    let claims = ActionClaims {
        jti: "j".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_AGENT_COMPUTER.into(),
        sub: "agent".into(),
        uid: "user".into(),
        tid: "task".into(),
        rid: "req".into(),
        did: "dec".into(),
        tool: "computer@1:click".into(),
        ah: "h".into(),
        iat: NOW,
        exp: NOW + 60,
        una: false,
    };
    mint_action(key, &claims).unwrap()
}

fn trusts(keys: &TrustedKeys, key: &SigningKey) -> bool {
    verify_action(&action(key), &keys.snapshot(NOW), NOW, 0).is_ok()
}

fn refusal(result: Result<u32, tonic::Status>) -> String {
    let status = result.unwrap_err();
    assert_eq!(status.code(), Code::FailedPrecondition);
    status.message().to_string()
}

#[test]
fn a_root_signed_set_is_trusted() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = trusting(&root);
    assert!(!trusts(&keys, &guard));
    assert_eq!(keys.accept(&signed(&root, &[&guard]), NOW).unwrap(), 1);
    assert!(trusts(&keys, &guard));
}

#[test]
fn only_keys_not_past_not_after_are_counted() {
    let (root, live, old) = (
        root(),
        SigningKey::generate("g1"),
        SigningKey::generate("g0"),
    );
    let claims = KeySetClaims {
        iss: "policy-guard".into(),
        aud: AUDIENCE_KEY_SET.into(),
        iat: NOW,
        exp: NOW + 600,
        keys: vec![published(&live, NOW + 60), published(&old, NOW)],
    };
    let set = mint_key_set(&root, &claims).unwrap();
    assert_eq!(trusting(&root).accept(&set, NOW).unwrap(), 1);
}

#[test]
fn an_unsigned_set_is_refused_and_the_trusted_keys_stay() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = trusting(&root);
    keys.accept(&signed(&root, &[&guard]), NOW).unwrap();
    assert_eq!(refusal(keys.accept("", NOW)), "key_set_unsigned");
    assert!(trusts(&keys, &guard));
}

#[test]
fn a_set_signed_by_another_root_or_malformed_is_invalid() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = trusting(&root);
    keys.accept(&signed(&root, &[&guard]), NOW).unwrap();
    let rogue = SigningKey::generate("g2");
    let foreign = signed(&self::root(), &[&rogue]);
    assert_eq!(refusal(keys.accept(&foreign, NOW)), "key_set_invalid");
    assert_eq!(
        refusal(keys.accept("v4.public.junk", NOW)),
        "key_set_invalid"
    );
    assert_eq!(refusal(keys.accept(&action(&root), NOW)), "key_set_invalid");
    assert!(trusts(&keys, &guard));
    assert!(!trusts(&keys, &rogue));
}

#[test]
fn an_expired_set_is_refused() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = trusting(&root);
    let set = signed_at(&root, NOW - 1000, &[&guard]);
    assert_eq!(refusal(keys.accept(&set, NOW)), "key_set_expired");
    assert!(!trusts(&keys, &guard));
}

#[test]
fn a_held_set_is_not_used_past_its_exp_and_skew_until_a_fresh_one_arrives() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = trusting(&root);
    keys.accept(&signed(&root, &[&guard]), NOW).unwrap();
    let last = NOW + 600 + CLOCK_SKEW_SECS;
    assert!(!keys.snapshot(last).is_empty());
    assert!(keys.snapshot(last + 1).is_empty());
    assert_eq!(
        keys.accept(&signed_at(&root, NOW - 1, &[&guard]), NOW + 1)
            .unwrap(),
        0,
        "the iat rollback rule still holds"
    );
    assert!(keys.snapshot(last + 1).is_empty());
    keys.accept(&signed_at(&root, last, &[&guard]), last + 1)
        .unwrap();
    assert!(!keys.snapshot(last + 1).is_empty());
}

#[test]
fn an_older_set_after_a_newer_one_is_ignored() {
    let (root, new, old) = (
        root(),
        SigningKey::generate("g2"),
        SigningKey::generate("g1"),
    );
    let keys = trusting(&root);
    keys.accept(&signed_at(&root, NOW, &[&new]), NOW).unwrap();
    assert_eq!(
        keys.accept(&signed_at(&root, NOW - 1, &[&old]), NOW)
            .unwrap(),
        0
    );
    assert!(trusts(&keys, &new));
    assert!(!trusts(&keys, &old));
}

#[test]
fn a_set_with_the_same_iat_replaces_the_keys() {
    let (root, a, b) = (
        root(),
        SigningKey::generate("g1"),
        SigningKey::generate("g2"),
    );
    let keys = trusting(&root);
    keys.accept(&signed(&root, &[&a]), NOW).unwrap();
    assert_eq!(keys.accept(&signed(&root, &[&b]), NOW).unwrap(), 1);
    assert!(trusts(&keys, &b));
    assert!(!trusts(&keys, &a));
}

#[test]
fn a_signed_empty_set_revokes_every_key() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = trusting(&root);
    keys.accept(&signed(&root, &[&guard]), NOW).unwrap();
    assert_eq!(
        keys.accept(&signed_at(&root, NOW + 1, &[]), NOW).unwrap(),
        0
    );
    assert!(keys.snapshot(NOW).is_empty());
}

#[test]
fn without_a_root_every_set_is_refused() {
    let (root, guard) = (root(), SigningKey::generate("g1"));
    let keys = TrustedKeys::new(None);
    let set = signed(&root, &[&guard]);
    assert_eq!(refusal(keys.accept(&set, NOW)), "key_set_root_missing");
    assert_eq!(refusal(keys.accept("", NOW)), "key_set_root_missing");
    assert!(keys.snapshot(NOW).is_empty());
}

fn root_file(content: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("keyset-root.pub");
    std::fs::write(&path, content).unwrap();
    (dir, path)
}

#[test]
fn load_root_reads_32_hex_bytes() {
    let key = root().public_key_bytes();
    let (_d, path) = root_file(&format!("{}\n", hex::encode(key)));
    assert_eq!(load_root(&path).unwrap(), key);
    let (_d, path) = root_file(&format!("  {}\t\n", hex::encode_upper(key)));
    assert_eq!(load_root(&path).unwrap(), key);
}

#[test]
fn load_root_refuses_bad_content_without_echoing_it() {
    let key = root().public_key_bytes();
    let (_d, path) = root_file("zz-not-hex");
    let err = load_root(&path).unwrap_err();
    assert!(!err.contains("zz-not-hex"), "{err}");
    let (_d, path) = root_file(&hex::encode(&key[..31]));
    assert!(load_root(&path).unwrap_err().contains("32 bytes"));
    let (_d, path) = root_file("");
    assert!(load_root(&path).is_err());
    assert!(load_root(Path::new("/nonexistent/keyset-root.pub")).is_err());
}

pub(crate) fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

async fn serve(ca: &TestCa, keys: Arc<TrustedKeys>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(RootedKeyPublisher::new(keys).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

fn client(ca: &TestCa, uri: &str, port: u16) -> KeyDistributionClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    KeyDistributionClient::new(channel)
}

fn unsigned_keys(key: &SigningKey) -> Vec<PublicKey> {
    vec![PublicKey {
        kid: key.kid.clone(),
        ed25519: key.public_key_bytes().to_vec(),
        not_before: None,
        not_after: None,
    }]
}

#[tokio::test]
async fn the_runtime_publishes_signed_sets_and_unsigned_keys_are_ignored() {
    let (ca, root, guard) = (TestCa::new(), root(), SigningKey::generate("g1"));
    let keys = Arc::new(trusting(&root));
    let port = serve(&ca, keys.clone()).await;
    let mut runtime = client(&ca, "spiffe://magnet.local/computer-runtime", port);
    let rogue = SigningKey::generate("g2");
    let err = runtime
        .publish_keys(ProtoKeySet {
            keys: unsigned_keys(&rogue),
            signed_key_set: String::new(),
        })
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "key_set_unsigned")
    );
    let now = crate::keys::unix_now();
    let claims = KeySetClaims {
        iss: "policy-guard".into(),
        aud: AUDIENCE_KEY_SET.into(),
        iat: now,
        exp: now + 600,
        keys: vec![published(&guard, now + 3600)],
    };
    let res = runtime
        .publish_keys(ProtoKeySet {
            keys: unsigned_keys(&rogue),
            signed_key_set: mint_key_set(&root, &claims).unwrap(),
        })
        .await
        .unwrap();
    assert_eq!(res.into_inner().accepted, 1);
    let snapshot: Arc<KeySet> = keys.snapshot(now);
    assert!(verify_action(&action(&guard), &snapshot, NOW, 0).is_ok());
    assert!(verify_action(&action(&rogue), &snapshot, NOW, 0).is_err());
}

#[tokio::test]
async fn only_the_runtime_may_publish() {
    let (ca, root, guard) = (TestCa::new(), root(), SigningKey::generate("g1"));
    let keys = Arc::new(trusting(&root));
    let port = serve(&ca, keys.clone()).await;
    for uri in [
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
    ] {
        let err = client(&ca, uri, port)
            .publish_keys(ProtoKeySet {
                keys: Vec::new(),
                signed_key_set: signed_at(&root, crate::keys::unix_now(), &[&guard]),
            })
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{uri}");
    }
    assert!(keys.snapshot(crate::keys::unix_now()).is_empty());
}
