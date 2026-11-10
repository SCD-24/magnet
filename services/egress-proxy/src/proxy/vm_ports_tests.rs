//! CONNECT to non-web ports through the VM listener, against a fake Guard keyed
//! as the real one keys approvals: bare host for 80/443, `host:port` otherwise.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::ServerName;
use service_kit::mtls::MtlsConfig;
use service_kit::mtls_stream::client_config;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use token_verify::keys::KeyState;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{timeout, Instant};
use tokio_rustls::TlsConnector;

use crate::credentials_tests::FakeStore;
use crate::proxy::vm_intercept_tests::rig_cfg;
use crate::proxy::vm_tests::{echo_harness, vm_harness};
use crate::proxy::{serve_vm_mtls, vm_tls_acceptor, ProxyConfig, ProxyState};
use crate::test_util::{raw, test_config, MapLookup};
use crate::vm::ca_tests::guest_tls;
use crate::vm::gate::EnforceGate;
use crate::vm::gate_tests::AGENT;
use crate::vm::policy::HostList;
use crate::vm::ports::PortPolicy;
use crate::vm::ports_tests::KeyedGuard;
use crate::vm::GateMode;

const UP: &str = "up.test";
const INNER: &str = "inner.test";
const V2: &str = "MAGNET-VM 2 VM01 u1\r\n";
const SYSTEM: &str = "MAGNET-VM 1 VM01\r\nMAGNET-AGENT system\r\n";

fn agent_head() -> String {
    format!("{V2}MAGNET-AGENT {AGENT}\r\n")
}

fn connect_req(head: &str, target: &str) -> String {
    format!("{head}CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n")
}

fn switched(on: bool, mode: GateMode, gate: Option<Arc<EnforceGate>>) -> impl Fn(&mut ProxyConfig) {
    move |c| {
        c.vm.ports = PortPolicy {
            non_web: on,
            ..c.vm.ports
        };
        c.vm.gate_mode = mode;
        c.vm.gate.clone_from(&gate);
    }
}

fn enforcing_on(guard: &Arc<KeyedGuard>) -> impl Fn(&mut ProxyConfig) {
    switched(true, GateMode::Enforce, Some(guard.gate()))
}

fn assert_refused(reply: &(u16, String), status: u16, reason: &str) {
    assert_eq!(reply.0, status, "{}", reply.1);
    let body = format!(r#"{{"reason":"{reason}"}}"#);
    assert!(reply.1.contains(&body), "{reason}: {}", reply.1);
}

/// Sends a CONNECT and returns the open stream and the response head.
async fn open(vm: SocketAddr, head: &str, target: &str) -> (TcpStream, String) {
    let mut s = TcpStream::connect(vm).await.unwrap();
    s.write_all(connect_req(head, target).as_bytes())
        .await
        .unwrap();
    let mut got = Vec::new();
    while !got.ends_with(b"\r\n\r\n") {
        match s.read_u8().await {
            Ok(b) => got.push(b),
            Err(_) => break,
        }
    }
    (s, String::from_utf8_lossy(&got).to_string())
}

async fn opened(vm: SocketAddr, target: &str) -> TcpStream {
    let (s, head) = open(vm, &agent_head(), target).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{target}: {head}");
    s
}

async fn echoes(s: &mut TcpStream, bytes: &[u8]) {
    s.write_all(bytes).await.unwrap();
    let mut back = vec![0u8; bytes.len()];
    s.read_exact(&mut back).await.unwrap();
    assert_eq!(back, bytes);
}

#[tokio::test]
async fn switch_off_refuses_non_443_connect_as_today_without_asking() {
    let guard = KeyedGuard::allowing(&[(UP, 0), (UP, 22), (UP, 80)]);
    let h = vm_harness(switched(false, GateMode::Enforce, Some(guard.gate()))).await;
    for port in [22, 80] {
        let reply = raw(h.vm, &connect_req(&agent_head(), &format!("{UP}:{port}"))).await;
        assert_refused(&reply, 403, "port_not_allowed");
    }
    assert!(guard.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn switch_off_asks_the_guard_for_443_with_an_unspecified_port() {
    let guard = KeyedGuard::allowing(&[(UP, 0)]);
    let h = echo_harness(switched(false, GateMode::Enforce, Some(guard.gate()))).await;
    let mut s = opened(h.vm, &format!("{UP}:443")).await;
    echoes(&mut s, b"ping").await;
    assert_eq!(*guard.asked.lock().unwrap(), vec![(UP.to_owned(), 0)]);
}

#[tokio::test]
async fn switch_on_tunnels_a_port_the_guard_allows_as_host_port() {
    let guard = KeyedGuard::allowing(&[(UP, 22)]);
    let h = echo_harness(enforcing_on(&guard)).await;
    let mut s = opened(h.vm, &format!("{UP}:22")).await;
    echoes(&mut s, b"SSH-2.0-test\r\n").await;
    assert_eq!(*guard.asked.lock().unwrap(), vec![(UP.to_owned(), 22)]);
}

#[tokio::test]
async fn switch_on_asks_for_approval_when_only_the_bare_host_is_allowed() {
    let guard = KeyedGuard::allowing(&[(UP, 0)]);
    let h = echo_harness(enforcing_on(&guard)).await;
    drop(opened(h.vm, &format!("{UP}:443")).await);
    let reply = raw(h.vm, &connect_req(&agent_head(), &format!("{UP}:22"))).await;
    assert_refused(&reply, 403, "approval_required");
    assert_eq!(*guard.raised.lock().unwrap(), vec![(UP.to_owned(), 22)]);
}

#[tokio::test]
async fn switch_on_connect_80_is_a_plain_tunnel() {
    let guard = KeyedGuard::allowing(&[(UP, 0)]);
    let h = echo_harness(enforcing_on(&guard)).await;
    let mut s = opened(h.vm, &format!("{UP}:80")).await;
    echoes(&mut s, b"not http at all\r\n\r\n").await;
    assert_eq!(*guard.asked.lock().unwrap(), vec![(UP.to_owned(), 0)]);
}

#[tokio::test]
async fn switch_on_never_intercepts_off_443() {
    let guard = KeyedGuard::allowing(&[(UP, 8443)]);
    let r = rig_cfg(enforcing_on(&guard)).await;
    let s = opened(r.vm, &format!("{UP}:8443")).await;
    let tls = guest_tls(s, &r.proxy_root, UP).await;
    assert!(tls.is_err(), "the proxy minted a leaf for port 8443");
}

#[tokio::test]
async fn switch_on_refuses_private_and_loopback_on_every_port() {
    let targets = ["10.0.0.1:22", "127.0.0.1:5432", "localhost:22", "[::1]:22"];
    let allowed: Vec<_> = [("10.0.0.1", 22), ("127.0.0.1", 5432), ("localhost", 22)]
        .into_iter()
        .chain([("[::1]", 22), (INNER, 22)])
        .collect();
    let guard = KeyedGuard::allowing(&allowed);
    let on = enforcing_on(&guard);
    let h = vm_harness(move |c| {
        on(c);
        c.lookup = MapLookup::of(&[(UP, "93.184.216.34"), (INNER, "10.0.0.5")]);
    })
    .await;
    let inner = format!("{INNER}:22");
    for target in targets.into_iter().chain([inner.as_str()]) {
        let reply = raw(h.vm, &connect_req(&agent_head(), target)).await;
        assert_refused(&reply, 403, "destination_private");
    }
}

#[tokio::test]
async fn switch_on_keeps_non_web_ports_shut_without_an_enforcing_gate_or_for_system() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let h = echo_harness(switched(true, mode, None)).await;
        let reply = raw(h.vm, &connect_req(&agent_head(), &format!("{UP}:22"))).await;
        assert_refused(&reply, 403, "port_not_allowed");
        drop(opened(h.vm, &format!("{UP}:80")).await);
    }
    let guard = KeyedGuard::allowing(&[(UP, 22)]);
    let on = enforcing_on(&guard);
    let h = echo_harness(move |c| {
        on(c);
        c.vm.system_allowlist = HostList::parse(UP).unwrap();
    })
    .await;
    let reply = raw(h.vm, &connect_req(SYSTEM, &format!("{UP}:22"))).await;
    assert_refused(&reply, 403, "port_not_allowed");
}

/// What an SSH server sends first, before the client has written anything.
const BANNER: &[u8] = b"SSH-2.0-test\r\n";
/// How long a silent client waits for the upstream's first bytes.
const BANNER_WAIT: Duration = Duration::from_secs(1);
/// Public address the fake DNS returns for [`UP`].
const PUBLIC_IP: &str = "93.184.216.34";
const RUNTIME_ID: &str = "spiffe://magnet.local/computer-runtime";
const PROXY_ID: &str = "spiffe://magnet.local/egress-proxy";

/// An upstream that writes [`BANNER`] on accept, then holds the connection open.
async fn banner_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let _ = s.write_all(BANNER).await;
                let _ = s.read_to_end(&mut Vec::new()).await;
            });
        }
    });
    addr
}

/// The VM listener over mTLS, as production serves it, tunnelling [`UP`] to `upstream`.
async fn mtls_vm(ca: &TestCa, upstream: SocketAddr, guard: &Arc<KeyedGuard>) -> SocketAddr {
    let mut config = test_config(upstream);
    config.lookup = MapLookup::of(&[(UP, PUBLIC_IP)]);
    config.vm_test_route = Some((UP.into(), upstream));
    enforcing_on(guard)(&mut config);
    let store = Arc::new(FakeStore::new(INNER, "h", "v", None));
    let state = ProxyState::with_config(Arc::new(KeyState::new()), store, HashSet::new(), config);
    let own = ca.issue(PROXY_ID);
    let mtls = MtlsConfig::from_pems(own.cert_pem, own.key_pem, ca.ca_pem());
    let acceptor = vm_tls_acceptor(&mtls);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let vm = listener.local_addr().unwrap();
    tokio::spawn(serve_vm_mtls(listener, Arc::new(state), acceptor.unwrap()));
    vm
}

/// The upstream speaks first: its banner reaches a client that has sent nothing past the
/// CONNECT, through the proxy's real mTLS VM listener.
#[tokio::test]
async fn a_banner_the_upstream_sends_first_reaches_a_silent_client_over_mtls() {
    let guard = KeyedGuard::allowing(&[(UP, 22)]);
    let ca = TestCa::new();
    let vm = mtls_vm(&ca, banner_server().await, &guard).await;
    let svid = ca.issue(RUNTIME_ID);
    let mtls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
    let tcp = TcpStream::connect(vm).await.unwrap();
    let name = ServerName::try_from(TEST_DNS_NAME).unwrap();
    let connector = TlsConnector::from(client_config(&mtls).unwrap());
    let mut tls = connector.connect(name, tcp).await.unwrap();
    // As in production: the relay's preamble, then the daemon's line and CONNECT, which
    // asks for no close.
    tls.write_all(V2.as_bytes()).await.unwrap();
    let t = format!("{UP}:22");
    let request = format!("MAGNET-AGENT {AGENT}\r\nCONNECT {t} HTTP/1.1\r\nHost: {t}\r\n\r\n");
    tls.write_all(request.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(tls.read_u8().await.unwrap());
    }
    assert!(head.starts_with(b"HTTP/1.1 200"), "{head:?}");
    let mut got = vec![0u8; BANNER.len()];
    let read = timeout(BANNER_WAIT, tls.read_exact(&mut got)).await;
    read.expect("the banner was held back").unwrap();
    assert_eq!(got, BANNER);
}

/// Waits for the peer to close; `None` if it is still open after `limit`.
async fn closes_within(s: &mut TcpStream, limit: Duration) -> Option<Duration> {
    let started = Instant::now();
    let mut rest = Vec::new();
    let closed = timeout(limit, s.read_to_end(&mut rest)).await.is_ok();
    closed.then(|| started.elapsed())
}

#[tokio::test(start_paused = true)]
async fn idle_timeout_follows_the_port_class() {
    let guard = KeyedGuard::allowing(&[(UP, 0), (UP, 22)]);
    let on = enforcing_on(&guard);
    let h = echo_harness(move |c| {
        on(c);
        c.vm.tunnel_idle = Duration::from_secs(2);
        c.vm.ports.non_web_idle = Duration::from_secs(600);
    })
    .await;
    let mut web = opened(h.vm, &format!("{UP}:443")).await;
    let mut ssh = opened(h.vm, &format!("{UP}:22")).await;
    let web_idle = closes_within(&mut web, Duration::from_secs(60)).await;
    assert!(web_idle.is_some(), "web tunnel outlived its idle timeout");
    assert_eq!(
        closes_within(&mut ssh, Duration::from_secs(300)).await,
        None
    );
    assert!(closes_within(&mut ssh, Duration::from_secs(600))
        .await
        .is_some());
}
