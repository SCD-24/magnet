//! Interception CA: configuration errors, leaf contents and the leaf cache.
//! Trust is checked with a real TLS client that pins only the given root.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair, SanType};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::client::TlsStream;
use tokio_rustls::{TlsAcceptor, TlsConnector};

use super::ca::{VmCa, LEAF_RENEW_AFTER, MAX_LEAVES};
use super::{VmConfig, VM_CA_CERT_ENV, VM_CA_KEY_ENV};
use crate::test_util::Log;

const HOST: &str = "git.test";
/// Longest a leaf may be valid for.
const MAX_VALIDITY_SECS: i64 = 24 * 3600;

/// A fresh self-signed CA as `(cert PEM, key PEM)`.
pub(crate) fn test_ca() -> (String, String) {
    let key = KeyPair::generate().unwrap();
    let mut params = CertificateParams::new(Vec::new()).unwrap();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    (params.self_signed(&key).unwrap().pem(), key.serialize_pem())
}

pub(crate) fn test_vm_ca() -> (VmCa, String) {
    let (cert, key) = test_ca();
    (VmCa::from_pem(&cert, &key).unwrap(), cert)
}

/// A TLS client trusting only `root_pem`, offering `http/1.1`.
pub(crate) fn client_pinned_to(root_pem: &str) -> TlsConnector {
    let mut roots = RootCertStore::empty();
    let der = CertificateDer::from_pem_slice(root_pem.as_bytes()).unwrap();
    roots.add(der).unwrap();
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec(), b"h2".to_vec()];
    TlsConnector::from(Arc::new(config))
}

fn is_complete(buf: &[u8]) -> bool {
    let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
        return false;
    };
    let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
    if head.contains("transfer-encoding: chunked") {
        return buf.ends_with(b"0\r\n\r\n");
    }
    let length = head
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
        .and_then(|v| v.trim().parse::<usize>().ok());
    buf.len() >= end + 4 + length.unwrap_or(0)
}

async fn read_full<S: AsyncRead + Unpin>(s: &mut S) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    while !is_complete(&buf) {
        match s.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    String::from_utf8_lossy(&buf).to_string()
}

/// TLS upstream for `host`: logs each request's raw bytes (what arrived, on
/// EOF, so a cut upload shows as incomplete), answers `reply` and closes.
/// Returns its address, the log and the root that signs its certificate.
pub(crate) async fn tls_upstream(host: &str, reply: String) -> (SocketAddr, Log, String) {
    let (ca, root) = test_vm_ca();
    let acceptor = TlsAcceptor::from(ca.server_config(host).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log = Log::default();
    let log2 = log.clone();
    tokio::spawn(async move {
        loop {
            let (s, _) = listener.accept().await.unwrap();
            let (acceptor, log, reply) = (acceptor.clone(), log2.clone(), reply.clone());
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(s).await else {
                    return;
                };
                let req = read_full(&mut tls).await;
                log.lock().unwrap().push(req);
                let _ = tls.write_all(reply.as_bytes()).await;
                let _ = tls.shutdown().await;
            });
        }
    });
    (addr, log, root)
}

/// Sends the preamble and a CONNECT; returns the stream and the response head.
pub(crate) async fn guest_connect(
    vm: SocketAddr,
    preamble: &str,
    host: &str,
) -> (TcpStream, String) {
    let mut s = TcpStream::connect(vm).await.unwrap();
    let req = format!("{preamble}CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        match s.read_u8().await {
            Ok(b) => head.push(b),
            Err(_) => break,
        }
    }
    (s, String::from_utf8_lossy(&head).to_string())
}

/// TLS toward `host` over `s`, trusting only `root_pem`.
pub(crate) async fn guest_tls(
    s: TcpStream,
    root_pem: &str,
    host: &str,
) -> std::io::Result<TlsStream<TcpStream>> {
    let name = ServerName::try_from(host.to_owned()).unwrap();
    client_pinned_to(root_pem).connect(name, s).await
}

/// Writes `request` and returns everything answered until the stream ends.
pub(crate) async fn exchange(tls: &mut TlsStream<TcpStream>, request: &str) -> String {
    tls.write_all(request.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let _ = tls.read_to_end(&mut buf).await;
    String::from_utf8_lossy(&buf).to_string()
}

async fn handshake(server: Arc<ServerConfig>, root_pem: &str, name: &str) -> bool {
    let (client_io, server_io) = tokio::io::duplex(16 * 1024);
    let name = ServerName::try_from(name.to_owned()).unwrap();
    let connect = client_pinned_to(root_pem).connect(name, client_io);
    let accept = TlsAcceptor::from(server).accept(server_io);
    tokio::join!(connect, accept).0.is_ok()
}

#[tokio::test]
async fn leaf_is_trusted_only_for_its_host_and_its_ca() {
    let (ca, root) = test_vm_ca();
    let server = ca.server_config(HOST).unwrap();
    assert!(handshake(server.clone(), &root, HOST).await);
    assert!(!handshake(server.clone(), &root, "other.test").await);
    let (other_root, _) = test_ca();
    assert!(!handshake(server, &other_root, HOST).await);
}

#[test]
fn leaf_names_exactly_the_host_and_lasts_at_most_a_day() {
    let (ca, _) = test_vm_ca();
    let params = CertificateParams::from_ca_cert_der(&ca.mint(HOST).unwrap().der).unwrap();
    let [SanType::DnsName(name)] = params.subject_alt_names.as_slice() else {
        panic!("SANs: {:?}", params.subject_alt_names);
    };
    assert_eq!(name.as_str(), HOST);
    assert_eq!(params.is_ca, IsCa::ExplicitNoCa);
    let lifetime = params.not_after - params.not_before;
    assert!(lifetime.whole_seconds() <= MAX_VALIDITY_SECS, "{lifetime}");
    assert!(lifetime.whole_seconds() > 0);
}

#[test]
fn leaf_offers_only_http1() {
    let (ca, _) = test_vm_ca();
    let config = ca.server_config(HOST).unwrap();
    assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
}

#[tokio::test(start_paused = true)]
async fn leaf_cache_reuses_then_renews_before_expiry() {
    let (ca, _) = test_vm_ca();
    let first = ca.server_config(HOST).unwrap();
    assert!(Arc::ptr_eq(&first, &ca.server_config(HOST).unwrap()));
    let other = ca.server_config("other.test").unwrap();
    assert!(!Arc::ptr_eq(&first, &other));
    tokio::time::advance(LEAF_RENEW_AFTER).await;
    let renewed = ca.server_config(HOST).unwrap();
    assert!(!Arc::ptr_eq(&first, &renewed));
    assert!(Arc::ptr_eq(&renewed, &ca.server_config(HOST).unwrap()));
}

#[test]
fn leaf_cache_is_bounded() {
    let (ca, _) = test_vm_ca();
    for i in 0..=MAX_LEAVES {
        ca.server_config(&format!("h{i}.test")).unwrap();
    }
    assert_eq!(ca.cached_leaves(), MAX_LEAVES);
}

/// Writes `content` to a uniquely named file removed when the guard drops.
struct TempPem(PathBuf);

impl TempPem {
    fn new(label: &str, content: &str) -> Self {
        let name = format!("egress-ca-test-{}-{label}.pem", std::process::id());
        let path = std::env::temp_dir().join(name);
        std::fs::write(&path, content).unwrap();
        Self(path)
    }

    fn path(&self) -> String {
        self.0.display().to_string()
    }
}

impl Drop for TempPem {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn config_with(cert: Option<String>, key: Option<String>) -> Result<VmConfig, String> {
    VmConfig::from_vars(move |k| match k {
        VM_CA_CERT_ENV => cert.clone(),
        VM_CA_KEY_ENV => key.clone(),
        _ => None,
    })
}

#[test]
fn ca_config_off_when_unset_or_blank_and_on_with_a_valid_pair() {
    assert!(config_with(None, None).unwrap().ca.is_none());
    let blank = Some(String::new());
    assert!(config_with(blank.clone(), blank).unwrap().ca.is_none());
    let (cert, key) = test_ca();
    let (c, k) = (TempPem::new("ok-c", &cert), TempPem::new("ok-k", &key));
    let on = config_with(Some(c.path()), Some(k.path())).unwrap();
    assert!(on.ca.is_some());
}

#[test]
fn ca_config_half_set_is_an_error() {
    let (cert, _) = test_ca();
    let c = TempPem::new("half", &cert);
    assert!(config_with(Some(c.path()), None).is_err());
    assert!(config_with(None, Some(c.path())).is_err());
    assert!(config_with(Some(c.path()), Some(String::new())).is_err());
}

#[test]
fn ca_config_bad_material_is_an_error() {
    let (cert, key) = test_ca();
    let (_, other_key) = test_ca();
    let leaf_key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec![HOST.to_owned()])
        .unwrap()
        .self_signed(&leaf_key)
        .unwrap()
        .pem();
    let cases = [
        ("cert-garbage", "not a pem".to_owned(), key.clone()),
        ("key-garbage", cert.clone(), "not a pem".to_owned()),
        ("key-mismatch", cert, other_key),
        ("not-a-ca", leaf, leaf_key.serialize_pem()),
    ];
    for (label, cert_pem, key_pem) in cases {
        let c = TempPem::new(&format!("{label}-c"), &cert_pem);
        let k = TempPem::new(&format!("{label}-k"), &key_pem);
        let got = config_with(Some(c.path()), Some(k.path()));
        assert!(got.is_err(), "{label}");
    }
    let missing = Some("/nonexistent/egress-ca.pem".to_owned());
    assert!(config_with(missing.clone(), missing).is_err());
}

#[test]
fn ca_debug_and_config_errors_hide_the_key() {
    let (cert, key) = test_ca();
    let ca = VmCa::from_pem(&cert, &key).unwrap();
    let body = key.lines().nth(1).unwrap();
    assert!(!format!("{ca:?}").contains(body));
    let (_, other_key) = test_ca();
    let err = VmCa::from_pem(&cert, &other_key).unwrap_err();
    assert!(!err.contains(other_key.lines().nth(1).unwrap()), "{err}");
}
