//! The VM listener over real mTLS: only computer-runtime gets past the peer
//! check, and nothing else is read or answered.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use rustls::pki_types::ServerName;
use service_kit::mtls::MtlsConfig;
use service_kit::mtls_stream::client_config;
use service_kit::test_certs::{TestCa, TestSvid, TEST_DNS_NAME};
use token_verify::keys::KeyState;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{timeout, Instant};
use tokio_rustls::TlsConnector;

use super::vm_tests::{capture_logs, captured};
use super::vm_tls::HANDSHAKE_TIMEOUT;
use super::{serve_vm_mtls, vm_tls_acceptor, ProxyConfig, ProxyState};
use crate::credentials::{CredError, Credential, CredentialRecord, CredentialStore};
use crate::credentials_tests::FakeStore;
use crate::test_util::{http_response, test_config, Log, MapLookup};
use crate::vm::ca_tests::{client_pinned_to, test_vm_ca, tls_upstream};
use crate::vm::route_select::Route;

const UP: &str = "up.test";
const HANDLE: &str = "user.gh";
/// Obvious fake credential value.
const FAKE_SECRET: &str = "Bearer fake-secret-value";
const RUNTIME_ID: &str = "spiffe://magnet.local/computer-runtime";
const AGENT_WORKER_ID: &str = "spiffe://magnet.local/agent-worker";
/// A v2 preamble naming an agent the fake store lists, and the CONNECT that would make the proxy read the store.
const CLAIM: &str =
    "MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW\r\nCONNECT up.test:443 HTTP/1.1\r\nHost: up.test:443\r\n\r\n";
const GET: &str = "GET /x HTTP/1.1\r\nHost: up.test\r\nConnection: close\r\n\r\n";
const REFUSED_LOG: &str = "egress.vm_peer_refused";

/// [`FakeStore`] that also counts record reads; its index reads count themselves.
struct CountingStore {
    inner: FakeStore,
    record_reads: AtomicUsize,
}

#[tonic::async_trait]
impl CredentialStore for CountingStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        Ok(self.resolve_record(uid, handle).await?.cred)
    }

    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        self.record_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.resolve_record(uid, handle).await
    }

    async fn host_handle(&self, uid: &str, host: &str) -> Result<Option<String>, CredError> {
        self.inner.host_handle(uid, host).await
    }

    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        self.inner.host_routes(uid, host).await
    }
}

struct Rig {
    vm: SocketAddr,
    log: Log,
    store: Arc<CountingStore>,
    ca: TestCa,
    /// Trusted by the guest for intercepted connections.
    proxy_root: String,
}

async fn rig_cfg(tweak: impl FnOnce(&mut ProxyConfig)) -> Rig {
    let reply = http_response("200 OK", "", "ok");
    let (upstream, log, upstream_root) = tls_upstream(UP, reply).await;
    let (vm_ca, proxy_root) = test_vm_ca();
    let mut config = test_config(upstream);
    config.lookup = MapLookup::of(&[(UP, "93.184.216.34")]);
    config.vm_test_route = Some((UP.into(), upstream));
    config.vm_test_upstream_root = Some(upstream_root.into_bytes());
    config.vm.ca = Some(Arc::new(vm_ca));
    tweak(&mut config);
    let store = Arc::new(CountingStore {
        inner: FakeStore::new(UP, HANDLE, FAKE_SECRET, Some(UP)),
        record_reads: AtomicUsize::new(0),
    });
    let ca = TestCa::new();
    let vm = start_proxy(store.clone(), config, &ca).await;
    Rig {
        vm,
        log,
        store,
        ca,
        proxy_root,
    }
}

async fn start_proxy(store: Arc<CountingStore>, config: ProxyConfig, ca: &TestCa) -> SocketAddr {
    let keys = Arc::new(KeyState::new());
    let state = ProxyState::with_config(keys, store, HashSet::new(), config);
    let own = ca.issue("spiffe://magnet.local/egress-proxy");
    let mtls = MtlsConfig::from_pems(own.cert_pem, own.key_pem, ca.ca_pem());
    let acceptor = vm_tls_acceptor(&mtls).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let vm = listener.local_addr().unwrap();
    tokio::spawn(serve_vm_mtls(listener, Arc::new(state), acceptor));
    vm
}

async fn rig() -> Rig {
    rig_cfg(|_| {}).await
}

impl Rig {
    /// A client presenting `svid` and trusting this rig's bundle.
    fn client(&self, svid: TestSvid) -> TlsConnector {
        let mtls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, self.ca.ca_pem());
        TlsConnector::from(client_config(&mtls).unwrap())
    }

    fn assert_no_store_read(&self) {
        let index = self.store.inner.index_reads.load(Ordering::SeqCst);
        let records = self.store.record_reads.load(Ordering::SeqCst);
        assert_eq!((index, records), (0, 0), "index and record reads");
    }
}

fn proxy_name() -> ServerName<'static> {
    ServerName::try_from(TEST_DNS_NAME).unwrap()
}

/// Reads a response head; a stream that ends or fails first yields what came.
async fn read_head<S: AsyncRead + Unpin>(s: &mut S) -> String {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        match s.read_u8().await {
            Ok(b) => head.push(b),
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&head).to_string()
}

/// Dials over mTLS, sends `bytes` and returns the answer's head. TLS 1.3: a
/// server-side rejection only shows up here, on the read after the handshake.
async fn attempt(vm: SocketAddr, client: TlsConnector, bytes: &str) -> String {
    let tcp = TcpStream::connect(vm).await.unwrap();
    let Ok(mut tls) = client.connect(proxy_name(), tcp).await else {
        return String::new();
    };
    let _ = tls.write_all(bytes.as_bytes()).await;
    read_head(&mut tls).await
}

#[tokio::test]
async fn computer_runtime_reaches_interception_and_the_credential_is_injected() {
    let r = rig().await;
    let client = r.client(r.ca.issue(RUNTIME_ID));
    let tcp = TcpStream::connect(r.vm).await.unwrap();
    let mut outer = client.connect(proxy_name(), tcp).await.unwrap();
    outer.write_all(CLAIM.as_bytes()).await.unwrap();
    let head = read_head(&mut outer).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let name = ServerName::try_from(UP).unwrap();
    let guest = client_pinned_to(&r.proxy_root);
    let mut inner = guest.connect(name, outer).await.unwrap();
    inner.write_all(GET.as_bytes()).await.unwrap();
    let mut answer = String::new();
    let _ = inner.read_to_string(&mut answer).await;
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let seen = r.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(seen.contains(&FAKE_SECRET.to_ascii_lowercase()), "{seen}");
    assert_eq!(r.store.inner.index_reads.load(Ordering::SeqCst), 1);
    assert_eq!(r.store.record_reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn plain_tcp_with_a_v2_preamble_gets_nothing_and_reads_nothing() {
    let r = rig().await;
    let mut tcp = TcpStream::connect(r.vm).await.unwrap();
    tcp.write_all(CLAIM.as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    let _ = tcp.read_to_end(&mut answer).await;
    assert_eq!(answer, b"", "{}", String::from_utf8_lossy(&answer));
    r.assert_no_store_read();
    assert!(r.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn no_client_certificate_is_refused() {
    let r = rig().await;
    let client = client_pinned_to(&r.ca.ca_pem());
    assert_eq!(attempt(r.vm, client, CLAIM).await, "");
    r.assert_no_store_read();
}

/// The garbage line proves the order: reading it first would log a preamble error.
#[tokio::test]
async fn agent_worker_is_refused_before_the_preamble_is_read() {
    capture_logs();
    let r = rig().await;
    let claim = attempt(r.vm, r.client(r.ca.issue(AGENT_WORKER_ID)), CLAIM).await;
    assert_eq!(claim, "");
    let garbage = attempt(r.vm, r.client(r.ca.issue(AGENT_WORKER_ID)), "garbage\r\n").await;
    assert_eq!(garbage, "");
    r.assert_no_store_read();
    let logs = captured();
    let refused: Vec<&str> = logs.lines().filter(|l| l.contains(REFUSED_LOG)).collect();
    assert_eq!(refused.len(), 2, "{logs}");
    assert!(
        refused.iter().all(|l| l.contains("/agent-worker")),
        "{logs}"
    );
    assert!(refused.iter().all(|l| l.contains("WARN")), "{logs}");
    assert!(!logs.contains(TEST_DNS_NAME), "{logs}");
    assert!(!logs.contains("egress.vm_preamble"), "{logs}");
}

#[tokio::test]
async fn near_miss_identities_are_refused() {
    let r = rig().await;
    let suffixed = r.ca.issue("spiffe://magnet.local/computer-runtime/x");
    let foreign = r.ca.issue("spiffe://other.local/computer-runtime");
    let doubled = r.ca.issue_with_uris(&[RUNTIME_ID, AGENT_WORKER_ID]);
    for svid in [suffixed, foreign, doubled] {
        assert_eq!(attempt(r.vm, r.client(svid), CLAIM).await, "");
    }
    r.assert_no_store_read();
}

#[tokio::test]
async fn certificate_from_another_ca_is_refused() {
    let r = rig().await;
    let client = r.client(TestCa::new().issue(RUNTIME_ID));
    assert_eq!(attempt(r.vm, client, CLAIM).await, "");
    r.assert_no_store_read();
}

#[tokio::test(start_paused = true)]
async fn stalled_handshake_is_dropped_by_the_timeout() {
    let r = rig().await;
    let mut tcp = TcpStream::connect(r.vm).await.unwrap();
    let started = Instant::now();
    let mut answer = Vec::new();
    let read = timeout(HANDSHAKE_TIMEOUT * 2, tcp.read_to_end(&mut answer)).await;
    assert!(read.is_ok(), "still open past the handshake timeout");
    assert!(
        started.elapsed() >= HANDSHAKE_TIMEOUT,
        "{:?}",
        started.elapsed()
    );
    assert_eq!(answer, b"");
}

#[tokio::test]
async fn stalled_handshake_holds_no_tunnel_permit_or_vm_slot() {
    let r = rig_cfg(|c| {
        c.vm.max_tunnels = 1;
        c.vm.max_conns_per_vm = 1;
    })
    .await;
    let _stalled = TcpStream::connect(r.vm).await.unwrap();
    let head = attempt(r.vm, r.client(r.ca.issue(RUNTIME_ID)), CLAIM).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
}

#[test]
fn unusable_material_is_an_error() {
    let mtls = MtlsConfig::from_pems("no".into(), "no".into(), "no".into());
    assert!(vm_tls_acceptor(&mtls).is_err());
}
