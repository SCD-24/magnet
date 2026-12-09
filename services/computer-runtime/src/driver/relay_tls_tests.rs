//! Tests of `relay_tls.rs` over real TLS with in-memory certificates: what the relay of the
//! egress-proxy port accepts and refuses, the ports that stay plain, and the configuration.

use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use service_kit::mtls_stream::server_config;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufWriter};
use tokio::net::{TcpListener, UnixStream};
use tokio::sync::{mpsc, oneshot};
use tokio_rustls::{server, TlsAcceptor};

use super::*;
use crate::config::{Config, DriverConfig};
use crate::driver::firecracker::config::tests::{base_env, parse};
use crate::driver::firecracker::config::FirecrackerConfig;
use crate::driver::firecracker::transport::bind;
use crate::driver::firecracker::transport::tests::{closed, layout_in, relayed, ID};
use crate::driver::firecracker::vsock::{self, tests::Task};
use crate::driver::relay::Relays;

const RUNTIME_URI: &str = "spiffe://magnet.local/computer-runtime";
const PROXY_URI: &str = "spiffe://magnet.local/egress-proxy";
const GUARD_URI: &str = "spiffe://magnet.local/policy-guard";
/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);

/// The CA behind [`target`] and [`proxy_acceptor`].
fn ca() -> &'static TestCa {
    static CA: OnceLock<TestCa> = OnceLock::new();
    CA.get_or_init(TestCa::new)
}

fn mtls(issuer: &TestCa, uris: &[&str], bundle: &TestCa) -> MtlsConfig {
    let svid = issuer.issue_with_uris(uris);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, bundle.ca_pem())
}

/// A target at `addr` dialing as computer-runtime; no file is read.
pub(crate) fn target(addr: &str) -> EgressTarget {
    EgressTarget::new(addr.to_string(), &mtls(ca(), &[RUNTIME_URI], ca())).unwrap()
}

/// A [`target`] at `listener`, by the name the test certificates carry.
pub(crate) fn target_of(listener: &TcpListener) -> EgressTarget {
    target(&dns_addr(listener))
}

pub(crate) fn dns_addr(listener: &TcpListener) -> String {
    let port = listener.local_addr().unwrap().port();
    format!("{TEST_DNS_NAME}:{port}")
}

fn acceptor(mtls: &MtlsConfig) -> TlsAcceptor {
    TlsAcceptor::from(server_config(mtls).unwrap())
}

/// The acceptor of a proper Egress Proxy, trusting what [`target`] presents.
pub(crate) fn proxy_acceptor() -> TlsAcceptor {
    acceptor(&mtls(ca(), &[PROXY_URI], ca()))
}

/// Accepts a connection as a proper Egress Proxy and checks that the client is computer-runtime.
pub(crate) async fn accept_mtls(listener: &TcpListener) -> server::TlsStream<TcpStream> {
    let (tcp, _) = listener.accept().await.unwrap();
    let tls = proxy_acceptor().accept(tcp).await.unwrap();
    let peer = peer_workload(tls.get_ref().1.peer_certificates());
    assert_eq!(peer.as_deref(), Some("/computer-runtime"));
    tls
}

/// A fake proxy: for one connection, reports the client's workload and every byte it sent.
struct FakeProxy {
    addr: String,
    seen: mpsc::UnboundedReceiver<(Option<String>, Vec<u8>)>,
    _task: Task,
}

impl FakeProxy {
    async fn seen(&mut self) -> (Option<String>, Vec<u8>) {
        let seen = tokio::time::timeout(WAIT, self.seen.recv()).await;
        seen.expect("the proxy never finished").unwrap()
    }
}

async fn fake_proxy(acceptor: TlsAcceptor) -> FakeProxy {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = dns_addr(&listener);
    let (tx, seen) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let (mut workload, mut bytes) = (None, Vec::new());
        if let Ok(mut tls) = acceptor.accept(tcp).await {
            workload = peer_workload(tls.get_ref().1.peer_certificates());
            let _ = tls.read_to_end(&mut bytes).await;
        }
        let _ = tx.send((workload, bytes));
    });
    FakeProxy {
        addr,
        seen,
        _task: Task(task),
    }
}

/// A config rooted in `dir` relaying the egress-proxy port to `target`.
fn cfg_egress(dir: &Path, target: EgressTarget) -> FirecrackerConfig {
    let mut env = base_env();
    env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
    let mut cfg = parse(&env).unwrap();
    cfg.relays.egress_proxy = Some(target);
    cfg
}

/// Binds the egress relay in `dir` and returns it with a guest connected to it.
async fn guest_of(cfg: &FirecrackerConfig) -> (Relays, UnixStream) {
    let l = layout_in(cfg);
    let relays = bind(cfg, &l).unwrap();
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    (relays, UnixStream::connect(path).await.unwrap())
}

/// The relay closes a guest whose target is `proxy` and sends that target no byte.
async fn assert_refused(mut proxy: FakeProxy, target: EgressTarget) {
    let dir = tempfile::tempdir().unwrap();
    let cfg = cfg_egress(dir.path(), target);
    let (relays, mut guest) = guest_of(&cfg).await;
    closed(&mut guest).await;
    assert_eq!(proxy.seen().await.1, b"", "bytes reached the target");
    drop(relays);
}

#[tokio::test]
async fn the_preamble_and_guest_bytes_travel_inside_mtls() {
    let mut proxy = fake_proxy(proxy_acceptor()).await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = cfg_egress(dir.path(), target(&proxy.addr));
    let (relays, mut guest) = guest_of(&cfg).await;
    guest.write_all(b"hello").await.unwrap();
    guest.shutdown().await.unwrap();
    let (workload, bytes) = proxy.seen().await;
    assert_eq!(workload.as_deref(), Some("/computer-runtime"));
    let want = format!("MAGNET-VM 1 {ID}\r\nhello");
    assert_eq!(String::from_utf8(bytes).unwrap(), want);
    drop(relays);
}

/// Each server chains to the bundle and carries the name, and none is exactly `/egress-proxy`.
#[tokio::test]
async fn a_bundle_signed_server_of_another_identity_closes_the_guest_with_no_preamble() {
    let cases: [&[&str]; 5] = [
        &[GUARD_URI],
        &["spiffe://magnet.local/egress-proxy/x"],
        &["spiffe://other.example/egress-proxy"],
        &[],
        &[PROXY_URI, GUARD_URI],
    ];
    for uris in cases {
        let proxy = fake_proxy(acceptor(&mtls(ca(), uris, ca()))).await;
        let target = target(&proxy.addr);
        assert_refused(proxy, target).await;
    }
}

#[tokio::test]
async fn a_server_outside_the_bundle_closes_the_guest_with_no_preamble() {
    let other = TestCa::new();
    let proxy = fake_proxy(acceptor(&mtls(&other, &[PROXY_URI], ca()))).await;
    let target = target(&proxy.addr);
    assert_refused(proxy, target).await;
}

/// The server's certificate is fine but it trusts another CA: under TLS 1.3 the client's
/// handshake has finished by the time the rejection arrives.
#[tokio::test]
async fn a_server_rejecting_our_certificate_after_the_handshake_closes_the_guest() {
    let other = TestCa::new();
    let proxy = fake_proxy(acceptor(&mtls(ca(), &[PROXY_URI], &other))).await;
    let target = target(&proxy.addr);
    assert_refused(proxy, target).await;
}

/// The test certificates name `localhost` and no address, so an IP target is checked against an
/// IP name and refused.
#[tokio::test]
async fn an_ip_target_needs_a_certificate_for_that_ip() {
    let proxy = fake_proxy(proxy_acceptor()).await;
    let port = proxy.addr.rsplit_once(':').unwrap().1;
    let target = target(&format!("127.0.0.1:{port}"));
    assert_refused(proxy, target).await;
}

#[tokio::test]
async fn a_plain_target_closes_the_guest_and_gets_no_preamble() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let cfg = cfg_egress(dir.path(), target_of(&listener));
    let (relays, mut guest) = guest_of(&cfg).await;
    let (mut tcp, _) = listener.accept().await.unwrap();
    tcp.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n")
        .await
        .unwrap();
    closed(&mut guest).await;
    let mut got = Vec::new();
    let _ = tokio::time::timeout(WAIT, tcp.read_to_end(&mut got))
        .await
        .expect("the relay kept the connection open");
    let needle = b"MAGNET-VM";
    assert!(!got.windows(needle.len()).any(|w| w == needle));
    drop(relays);
}

/// Time is paused once the connection stands, so only the handshake's timer can end the wait.
#[tokio::test]
async fn a_target_that_never_answers_the_handshake_times_out() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let _silent = listener.accept().await.unwrap();
    tokio::time::pause();
    let secured = target_of(&listener).secure(tcp).await;
    assert_eq!(secured.err().as_deref(), Some("handshake timed out"));
}

/// A TCP target that echoes one connection.
async fn echo_target() -> (String, Task) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let (mut r, mut w) = stream.split();
        let _ = tokio::io::copy(&mut r, &mut w).await;
    });
    (addr, Task(task))
}

/// With mTLS configured for the egress port, the others still dial plain TCP (a TLS or preamble
/// byte would come back from the echo target before the guest's).
#[tokio::test]
async fn the_object_store_and_sync_ports_stay_plain_with_no_preamble() {
    let dir = tempfile::tempdir().unwrap();
    let (object_store, _object_task) = echo_target().await;
    let (sync, _sync_task) = echo_target().await;
    let mut cfg = cfg_egress(dir.path(), target("127.0.0.1:9"));
    cfg.relays.object_store = Some(object_store);
    cfg.relays.sync = Some(sync);
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    for port in [vsock::OBJECT_STORE_PORT, vsock::SYNC_PORT] {
        let path = l.relay_socket(port);
        let mut guest = UnixStream::connect(path).await.unwrap();
        assert!(relayed(&mut guest).await, "port {port}");
    }
    drop(relays);
}

/// A stream that holds bytes until flushed, as a TLS stream does with a full socket, loses
/// nothing through the copy loop, which never flushes.
#[tokio::test]
async fn a_relayed_write_reaches_the_target_without_a_later_write() {
    let (guest, mut guest_peer) = tokio::io::duplex(64);
    let (host, mut host_peer) = tokio::io::duplex(1);
    let held = FlushedWrites::new(BufWriter::new(host));
    let pump = tokio::spawn(service_kit::pump::pump(guest, held, None));
    guest_peer.write_all(b"tail").await.unwrap();
    let mut got = [0u8; 4];
    let read = tokio::time::timeout(WAIT, host_peer.read_exact(&mut got)).await;
    read.expect("the bytes stayed in the buffer").unwrap();
    assert_eq!(&got, b"tail");
    pump.abort();
}

/// What an SSH server sends first, before the client has written anything.
const BANNER: &[u8] = b"SSH-2.0-test\r\n";
/// How long a silent guest waits for the proxy's next bytes.
const BANNER_WAIT: Duration = Duration::from_secs(1);
/// The tunnel request the guest sends and the answer it gets.
const REQUEST: &[u8] = b"CONNECT up.test:22 HTTP/1.1\r\n\r\n";
const ANSWER: &[u8] = b"HTTP/1.1 200 OK\r\n\r\n";

/// A proxy that answers the guest's request, then writes [`BANNER`] in a record of its own
/// once `go` fires, and holds the connection open.
async fn banner_proxy(listener: TcpListener, go: oneshot::Receiver<()>) {
    let mut tls = accept_mtls(&listener).await;
    let mut got = vec![0u8; format!("MAGNET-VM 1 {ID}\r\n").len() + REQUEST.len()];
    tls.read_exact(&mut got).await.unwrap();
    tls.write_all(ANSWER).await.unwrap();
    tls.flush().await.unwrap();
    let _ = go.await;
    tls.write_all(BANNER).await.unwrap();
    tls.flush().await.unwrap();
    let _ = tls.read_to_end(&mut Vec::new()).await;
}

/// After the answer, the proxy speaks first: its banner reaches the guest, which writes nothing
/// more, through the relay's real mTLS connection.
#[tokio::test]
async fn bytes_the_proxy_sends_first_reach_a_silent_guest() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let cfg = cfg_egress(dir.path(), target_of(&listener));
    let (go, gone) = oneshot::channel();
    let _proxy = Task(tokio::spawn(banner_proxy(listener, gone)));
    let (relays, mut guest) = guest_of(&cfg).await;
    guest.write_all(REQUEST).await.unwrap();
    let mut answer = vec![0u8; ANSWER.len()];
    let read = tokio::time::timeout(WAIT, guest.read_exact(&mut answer)).await;
    read.expect("no answer").unwrap();
    go.send(()).unwrap();
    let mut banner = vec![0u8; BANNER.len()];
    let read = tokio::time::timeout(BANNER_WAIT, guest.read_exact(&mut banner)).await;
    read.expect("the banner was held back").unwrap();
    assert_eq!(banner, BANNER);
    drop(relays);
}

#[test]
fn the_server_name_is_the_host_of_the_target() {
    for (addr, want) in [
        ("egress-proxy:4213", "egress-proxy"),
        ("a.b-c.d:80", "a.b-c.d"),
        ("10.0.0.1:1", "10.0.0.1"),
        ("[fd00::1]:65535", "fd00::1"),
    ] {
        let want = ServerName::try_from(want).unwrap();
        assert_eq!(server_name(addr), Some(want), "{addr}");
    }
    assert!(matches!(
        server_name("10.0.0.1:1"),
        Some(ServerName::IpAddress(_))
    ));
    assert!(matches!(
        server_name("[fd00::1]:1"),
        Some(ServerName::IpAddress(_))
    ));
    assert!(matches!(
        server_name("egress-proxy:1"),
        Some(ServerName::DnsName(_))
    ));
}

#[test]
fn debug_output_shows_the_address_only() {
    assert_eq!(
        format!("{:?}", target("egress-proxy:4213")),
        r#"EgressTarget { addr: "egress-proxy:4213", .. }"#
    );
}

/// Writes a valid `COMPUTER_TLS_*` set into a new directory and points `env` at it.
fn tls_files(env: &mut HashMap<&'static str, String>) -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    let svid = ca().issue(RUNTIME_URI);
    for (key, name, pem) in [
        ("COMPUTER_TLS_CERT", "tls.crt", svid.cert_pem),
        ("COMPUTER_TLS_KEY", "tls.key", svid.key_pem),
        ("COMPUTER_TLS_BUNDLE", "bundle.pem", ca().ca_pem()),
    ] {
        let path = dir.path().join(name);
        std::fs::write(&path, pem).unwrap();
        env.insert(key, path.display().to_string());
    }
    dir
}

fn egress_env() -> HashMap<&'static str, String> {
    let mut env = base_env();
    env.insert("FIRECRACKER_EGRESS_PROXY_ADDR", "egress-proxy:4212".into());
    env
}

#[test]
fn relay_targets_are_read_and_mapped_to_their_vsock_ports() {
    let mut env = egress_env();
    let _tls = tls_files(&mut env);
    env.insert("FIRECRACKER_OBJECT_STORE_ADDR", "10.0.0.7:9000".into());
    env.insert("SHARED_FILES_S3_ENDPOINT", "http://minio:9000".into());
    let mut cfg = parse(&env).unwrap();
    assert_eq!(cfg.relays.sync, None, "never read from the environment");
    cfg.relays.sync = Some("127.0.0.1:4241".into());
    assert_eq!(
        cfg.relays.by_port(),
        [
            (4241, "127.0.0.1:4241"),
            (4212, "egress-proxy:4212"),
            (4243, "10.0.0.7:9000"),
        ]
    );
}

#[test]
fn an_egress_target_without_tls_files_is_a_config_error_naming_the_key() {
    let err = parse(&egress_env()).unwrap_err();
    assert_eq!(err.0, "COMPUTER_TLS_CERT");
    for key in [
        "COMPUTER_TLS_CERT",
        "COMPUTER_TLS_KEY",
        "COMPUTER_TLS_BUNDLE",
    ] {
        let mut env = egress_env();
        let dir = tls_files(&mut env);
        env.remove(key);
        assert_eq!(parse(&env).unwrap_err().0, key, "{key} unset");
        env.insert(key, "/nonexistent/file.pem".into());
        assert_eq!(parse(&env).unwrap_err().0, key, "{key} unreadable");
        let garbage = dir.path().join("garbage.pem");
        std::fs::write(&garbage, "not pem").unwrap();
        env.insert(key, garbage.display().to_string());
        assert_eq!(parse(&env).unwrap_err().0, key, "{key} invalid");
    }
}

#[test]
fn a_key_that_does_not_fit_its_certificate_is_a_config_error() {
    let mut env = egress_env();
    let dir = tls_files(&mut env);
    let other = dir.path().join("other.key");
    std::fs::write(&other, ca().issue(RUNTIME_URI).key_pem).unwrap();
    env.insert("COMPUTER_TLS_KEY", other.display().to_string());
    let err = parse(&env).unwrap_err();
    assert_eq!(err.0, "COMPUTER_TLS_*");
}

#[test]
fn the_fake_driver_needs_no_tls_files_for_an_egress_target() {
    let env = HashMap::from([
        ("DATABASE_URL", "postgres://u@h/d".to_string()),
        ("FIRECRACKER_EGRESS_PROXY_ADDR", "egress-proxy:4213".into()),
    ]);
    let cfg = Config::from_lookup(|k| env.get(k).cloned()).unwrap();
    assert_eq!(cfg.vm_driver, DriverConfig::Fake);
}
