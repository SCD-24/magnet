//! In-memory handshakes (no socket) showing which key exchange group each provider negotiates.

use std::sync::Arc;

use rustls::crypto::aws_lc_rs::kx_group;
use rustls::crypto::{CryptoProvider, SupportedKxGroup};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::{ClientConfig, HandshakeKind, NamedGroup, RootCertStore, ServerConfig};
use tokio_rustls::{TlsAcceptor, TlsConnector};

use crate::test_certs::{TestCa, TEST_DNS_NAME};
use crate::tls_provider::{parse_mode, provider, provider_for, KxMode, KX_ENV};

fn group_names(provider: &CryptoProvider) -> Vec<NamedGroup> {
    provider.kx_groups.iter().map(|g| g.name()).collect()
}

/// A server config and the CA that issued its certificate, built on `provider`.
fn server_on(provider: CryptoProvider, ca: &TestCa) -> Arc<ServerConfig> {
    let svid = ca.issue("spiffe://magnet.local/vault");
    let chain: Vec<_> = CertificateDer::pem_slice_iter(svid.cert_pem.as_bytes())
        .collect::<Result<_, _>>()
        .unwrap();
    let key = PrivateKeyDer::from_pem_slice(svid.key_pem.as_bytes()).unwrap();
    let config = ServerConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .unwrap();
    Arc::new(config)
}

fn client_on(provider: CryptoProvider, ca: &TestCa) -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    for der in CertificateDer::pem_slice_iter(ca.ca_pem().as_bytes()) {
        roots.add(der.unwrap()).unwrap();
    }
    let config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(config)
}

/// Handshakes over `tokio::io::duplex`; the group each side reports, `(client, server)`.
async fn negotiate(
    client: Arc<ClientConfig>,
    server: Arc<ServerConfig>,
) -> (NamedGroup, NamedGroup) {
    let (client_group, server_group, _) = negotiate_with_kind(client, server).await;
    (client_group, server_group)
}

/// Like [`negotiate`], also returning the client's view of the handshake kind (full, or full with
/// a `HelloRetryRequest`, which means the client's first key share was not accepted).
async fn negotiate_with_kind(
    client: Arc<ClientConfig>,
    server: Arc<ServerConfig>,
) -> (NamedGroup, NamedGroup, Option<HandshakeKind>) {
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let acceptor = TlsAcceptor::from(server);
    let serve = tokio::spawn(async move {
        let tls = acceptor.accept(server_io).await.unwrap();
        tls.get_ref()
            .1
            .negotiated_key_exchange_group()
            .unwrap()
            .name()
    });
    let name = ServerName::try_from(TEST_DNS_NAME).unwrap();
    let tls = TlsConnector::from(client)
        .connect(name, client_io)
        .await
        .unwrap();
    let client_group = tls
        .get_ref()
        .1
        .negotiated_key_exchange_group()
        .unwrap()
        .name();
    let kind = tls.get_ref().1.handshake_kind();
    (client_group, serve.await.unwrap(), kind)
}

#[test]
fn hybrid_first_lists_the_hybrid_group_then_the_classical_ones() {
    assert_eq!(
        group_names(&provider_for(KxMode::HybridFirst)),
        [
            NamedGroup::X25519MLKEM768,
            NamedGroup::X25519,
            NamedGroup::secp256r1,
            NamedGroup::secp384r1,
        ]
    );
}

#[test]
fn classical_lists_no_hybrid_group() {
    assert_eq!(
        group_names(&provider_for(KxMode::Classical)),
        [
            NamedGroup::X25519,
            NamedGroup::secp256r1,
            NamedGroup::secp384r1
        ]
    );
}

#[test]
fn the_process_provider_matches_the_environment() {
    // Reads the process environment once. Fails only if a developer exported MAGNET_TLS_KX.
    let mode = parse_mode(std::env::var(KX_ENV).ok().as_deref()).unwrap();
    assert_eq!(group_names(&provider()), group_names(&provider_for(mode)));
}

#[tokio::test]
async fn two_default_peers_negotiate_the_hybrid_group() {
    let ca = TestCa::new();
    let (client, server) = negotiate(
        client_on(provider_for(KxMode::HybridFirst), &ca),
        server_on(provider_for(KxMode::HybridFirst), &ca),
    )
    .await;
    assert_eq!(client, NamedGroup::X25519MLKEM768);
    assert_eq!(server, NamedGroup::X25519MLKEM768);
}

#[tokio::test]
async fn a_hybrid_client_falls_back_to_x25519_against_a_classical_only_server() {
    let ca = TestCa::new();
    let mut x25519_only = provider_for(KxMode::Classical);
    let x25519: &'static dyn SupportedKxGroup = kx_group::X25519;
    x25519_only.kx_groups = vec![x25519];
    let (client, server) = negotiate(
        client_on(provider_for(KxMode::HybridFirst), &ca),
        server_on(x25519_only, &ca),
    )
    .await;
    assert_eq!(client, NamedGroup::X25519);
    assert_eq!(server, NamedGroup::X25519);
}

#[tokio::test]
async fn classical_mode_on_both_sides_negotiates_x25519() {
    let ca = TestCa::new();
    let (client, server) = negotiate(
        client_on(provider_for(KxMode::Classical), &ca),
        server_on(provider_for(KxMode::Classical), &ca),
    )
    .await;
    assert_eq!(client, NamedGroup::X25519);
    assert_eq!(server, NamedGroup::X25519);
}

#[tokio::test]
async fn a_classical_client_still_reaches_a_hybrid_server() {
    let ca = TestCa::new();
    let (client, server) = negotiate(
        client_on(provider_for(KxMode::Classical), &ca),
        server_on(provider_for(KxMode::HybridFirst), &ca),
    )
    .await;
    assert_eq!(client, NamedGroup::X25519);
    assert_eq!(server, NamedGroup::X25519);
}

#[test]
fn the_variable_is_parsed_as_a_pure_function() {
    assert_eq!(parse_mode(None), Ok(KxMode::HybridFirst));
    assert_eq!(parse_mode(Some("")), Ok(KxMode::HybridFirst));
    assert_eq!(parse_mode(Some("  ")), Ok(KxMode::HybridFirst));
    assert_eq!(parse_mode(Some("classical")), Ok(KxMode::Classical));
    let err = parse_mode(Some("hybrid")).unwrap_err();
    let message = err.to_string();
    assert!(message.contains(KX_ENV), "{message}");
    assert!(message.contains("hybrid"), "{message}");
    // Case matters: a near miss is an error, not a silent default.
    assert!(parse_mode(Some("Classical")).is_err());
}

// sqlx 0.9 (feature `tls-rustls-aws-lc-rs`) ignores the process default provider and builds its
// client config from `rustls::crypto::aws_lc_rs::default_provider()`. The first group of that
// provider is therefore the first group the Postgres connections offer. It is the hybrid group
// only because the workspace enables rustls's `prefer-post-quantum` feature: these tests fail if
// that feature is dropped.
#[test]
fn the_aws_lc_rs_default_provider_lists_the_hybrid_group_first() {
    let provider = rustls::crypto::aws_lc_rs::default_provider();
    assert_eq!(provider.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
}

/// A client config built exactly as sqlx builds its own, trusting `ca`.
fn sqlx_style_client(ca: &TestCa) -> Arc<ClientConfig> {
    client_on(rustls::crypto::aws_lc_rs::default_provider(), ca)
}

#[tokio::test]
async fn an_sqlx_style_client_negotiates_the_hybrid_group_with_a_hybrid_only_server() {
    let ca = TestCa::new();
    let mut hybrid_only = provider_for(KxMode::HybridFirst);
    let hybrid: &'static dyn SupportedKxGroup = kx_group::X25519MLKEM768;
    hybrid_only.kx_groups = vec![hybrid];
    let (client, server, kind) =
        negotiate_with_kind(sqlx_style_client(&ca), server_on(hybrid_only, &ca)).await;
    assert_eq!(client, NamedGroup::X25519MLKEM768);
    assert_eq!(server, NamedGroup::X25519MLKEM768);
    // Without `prefer-post-quantum` the hybrid group is still offered, but last, so the client
    // sends an X25519 key share first and the hybrid-only server answers with a HelloRetryRequest.
    // The group then still comes out hybrid; only a Full handshake proves it was the first offer.
    assert_eq!(kind, Some(HandshakeKind::Full));
}

#[tokio::test]
async fn an_sqlx_style_client_falls_back_to_x25519_with_an_x25519_only_server() {
    let ca = TestCa::new();
    let mut x25519_only = provider_for(KxMode::Classical);
    let x25519: &'static dyn SupportedKxGroup = kx_group::X25519;
    x25519_only.kx_groups = vec![x25519];
    let (client, server) = negotiate(sqlx_style_client(&ca), server_on(x25519_only, &ca)).await;
    assert_eq!(client, NamedGroup::X25519);
    assert_eq!(server, NamedGroup::X25519);
}
