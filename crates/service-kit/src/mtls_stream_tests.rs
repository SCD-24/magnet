use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_rustls::{TlsAcceptor, TlsConnector};

use crate::mtls::MtlsConfig;
use crate::mtls_stream::{client_config, peer_workload, server_config};
use crate::test_certs::{TestCa, TEST_DNS_NAME};

const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";
const PROXY: &str = "spiffe://magnet.local/egress-proxy";

fn cfg(ca: &TestCa, uris: &[&str]) -> MtlsConfig {
    let svid = ca.issue_with_uris(uris);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// Accepts one connection; yields the peer workload, or the handshake error.
async fn serve_once(
    config: Arc<ServerConfig>,
) -> (SocketAddr, JoinHandle<io::Result<Option<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await?;
        let mut tls = TlsAcceptor::from(config).accept(tcp).await?;
        let peer = peer_workload(tls.get_ref().1.peer_certificates());
        tls.write_all(b"k").await?;
        tls.shutdown().await?;
        Ok(peer)
    });
    (addr, task)
}

/// Connects and reads one byte, so a TLS 1.3 late rejection surfaces here.
async fn connect(addr: SocketAddr, config: Arc<ClientConfig>) -> io::Result<()> {
    let tcp = TcpStream::connect(addr).await?;
    let name = ServerName::try_from(TEST_DNS_NAME).unwrap();
    let mut tls = TlsConnector::from(config).connect(name, tcp).await?;
    tls.read_u8().await.map(|_| ())
}

fn no_cert_client(ca: &TestCa) -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    for der in CertificateDer::pem_slice_iter(ca.ca_pem().as_bytes()) {
        roots.add(der.unwrap()).unwrap();
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(config)
}

#[tokio::test]
async fn client_from_bundle_connects_and_workload_is_read() {
    let ca = TestCa::new();
    let (addr, server) = serve_once(server_config(&cfg(&ca, &[PROXY])).unwrap()).await;
    connect(addr, client_config(&cfg(&ca, &[RUNTIME])).unwrap())
        .await
        .unwrap();
    assert_eq!(
        server.await.unwrap().unwrap().as_deref(),
        Some("/computer-runtime")
    );
}

#[tokio::test]
async fn client_without_certificate_fails_handshake() {
    let ca = TestCa::new();
    let (addr, server) = serve_once(server_config(&cfg(&ca, &[PROXY])).unwrap()).await;
    let _ = connect(addr, no_cert_client(&ca)).await;
    assert!(server.await.unwrap().is_err());
}

#[tokio::test]
async fn client_from_another_ca_fails_handshake() {
    let (ca, other) = (TestCa::new(), TestCa::new());
    let (addr, server) = serve_once(server_config(&cfg(&ca, &[PROXY])).unwrap()).await;
    let svid = other.issue(RUNTIME);
    let rogue = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
    let _ = connect(addr, client_config(&rogue).unwrap()).await;
    assert!(server.await.unwrap().is_err());
}

#[tokio::test]
async fn client_rejects_server_outside_bundle() {
    let (ca, other) = (TestCa::new(), TestCa::new());
    let (addr, server) = serve_once(server_config(&cfg(&other, &[PROXY])).unwrap()).await;
    assert!(connect(addr, client_config(&cfg(&ca, &[RUNTIME])).unwrap())
        .await
        .is_err());
    let _ = server.await;
}

async fn workload_of(uris: &[&str]) -> Option<String> {
    let ca = TestCa::new();
    let (addr, server) = serve_once(server_config(&cfg(&ca, &[PROXY])).unwrap()).await;
    connect(addr, client_config(&cfg(&ca, uris)).unwrap())
        .await
        .unwrap();
    server.await.unwrap().unwrap()
}

#[tokio::test]
async fn no_uri_san_yields_no_workload() {
    assert_eq!(workload_of(&[]).await, None);
}

#[tokio::test]
async fn several_uri_sans_yield_no_workload() {
    assert_eq!(workload_of(&[RUNTIME, PROXY]).await, None);
}

#[tokio::test]
async fn foreign_trust_domain_yields_no_workload() {
    assert_eq!(
        workload_of(&["spiffe://other.example/computer-runtime"]).await,
        None
    );
}

#[test]
fn missing_certificates_yield_no_workload() {
    assert_eq!(peer_workload(None), None);
    assert_eq!(peer_workload(Some(&[])), None);
}
