//! Guest-VM listener tests, plus the 4212 idle timeout and the decision log.
//!
//! Loopback test upstreams are neither public nor on port 80/443, so tests
//! map `up.test` to a public address in the fake DNS (policy sees a public
//! name) and set `vm_test_route`, a `cfg(test)`-only seam that dials the
//! loopback upstream after every check has passed.

use std::cell::RefCell;
use std::collections::HashSet;
use std::io;
use std::net::SocketAddr;
use std::sync::Once;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use std::sync::Arc;

use token_verify::keys::KeyState;

use crate::addr::{check_destination, Route};
use crate::credentials::NoCredentials;
use crate::proxy::{ProxyConfig, ProxyState};
use crate::test_util::{
    default_reply, fake_server, http_response, launch, raw, start_cfg, Harness, MapLookup,
};
use crate::vm::ca_tests::guest_connect;
use crate::vm::gate_tests::{FakeGuard, Reply, AGENT, ALLOW, ASK};
use crate::vm::policy::HostList;
use crate::vm::target::is_private_listed;
use crate::vm::GateMode;

/// Test destination name.
const UP: &str = "up.test";
/// Public address the fake DNS returns for [`UP`].
const PUBLIC_IP: &str = "93.184.216.34";
/// Name listed in the VM private allowlist by the tests below.
const LISTED: &str = "magnet.home.arpa";
/// Private address the fake DNS returns for [`LISTED`] and for [`OTHER`].
const PRIVATE_IP: &str = "192.168.1.10";
/// Private name that is never listed.
const OTHER: &str = "other.home.arpa";
/// Preamble sent by the test guest.
const PREAMBLE: &str = "MAGNET-VM 1 VM01\r\n";
/// Idle timeout used by the keep-alive test.
const IDLE: Duration = Duration::from_secs(1);
/// Upper bound before the keep-alive test fails instead of hanging.
const IDLE_GUARD: Duration = Duration::from_secs(10);
/// Body larger than the service cap (5 MiB).
const BIG: usize = 6 * 1024 * 1024;

pub(super) async fn vm_harness(tweak: impl FnOnce(&mut ProxyConfig)) -> Harness {
    let (upstream, log) = fake_server(default_reply).await;
    launch(upstream, log, true, move |c| {
        c.lookup = MapLookup::of(&[(UP, PUBLIC_IP)]);
        c.vm_test_route = Some((UP.into(), upstream));
        tweak(c);
    })
    .await
}

async fn echo_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut s, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    addr
}

fn connect_req(target: &str) -> String {
    format!("{PREAMBLE}CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n")
}

fn vm_get(method: &str, url: &str, extra: &str) -> String {
    format!("{PREAMBLE}{method} {url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n{extra}\r\n")
}

/// Sends a CONNECT and returns the open stream and the response head.
async fn open_tunnel(vm: SocketAddr) -> (TcpStream, String) {
    let mut s = TcpStream::connect(vm).await.unwrap();
    let req = format!("{PREAMBLE}CONNECT {UP}:443 HTTP/1.1\r\nHost: {UP}:443\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(s.read_u8().await.unwrap());
    }
    (s, String::from_utf8(head).unwrap())
}

pub(super) async fn echo_harness(tweak: impl FnOnce(&mut ProxyConfig)) -> Harness {
    let echo = echo_server().await;
    vm_harness(move |c| {
        c.vm_test_route = Some((UP.into(), echo));
        tweak(c);
    })
    .await
}

#[tokio::test]
async fn connect_tunnels_bytes_to_checked_name() {
    let h = echo_harness(|_| {}).await;
    let (mut s, head) = open_tunnel(h.vm).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    s.write_all(b"ping").await.unwrap();
    let mut back = [0u8; 4];
    s.read_exact(&mut back).await.unwrap();
    assert_eq!(&back, b"ping");
}

#[tokio::test]
async fn connect_refusals_private_literal_and_port() {
    let h = vm_harness(|c| {
        c.private_allowlist.insert("10.0.0.1:443".into());
    })
    .await;
    let (status, text) = raw(h.vm, &connect_req("10.0.0.1:443")).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"destination_private"}"#));
    let (status, text) = raw(h.vm, &connect_req(&format!("{UP}:22"))).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"port_not_allowed"}"#));
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn tunnel_cap_refuses_with_503() {
    let h = echo_harness(|c| c.vm.max_tunnels = 1).await;
    let (_held, head) = open_tunnel(h.vm).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let (status, text) = raw(h.vm, &connect_req(&format!("{UP}:443"))).await;
    assert_eq!(status, 503, "{text}");
    assert!(text.contains(r#"{"reason":"tunnel_cap"}"#));
}

#[tokio::test]
async fn post_is_refused_on_vm_listener() {
    let h = vm_harness(|_| {}).await;
    let (status, text) = raw(h.vm, &vm_get("POST", &format!("http://{UP}/x"), "")).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"method_not_allowed"}"#));
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn vm_request_with_token_gets_no_credential() {
    let h = vm_harness(|_| {}).await;
    let tok = h.token("v1", "u1", 1);
    let extra = format!("X-Execution-Token: {tok}\r\nAuthorization: Bearer caller-auth\r\n");
    let (status, text) = raw(h.vm, &vm_get("GET", &format!("http://{UP}/v1/x"), &extra)).await;
    assert_eq!(status, 200, "{text}");
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(!up.contains("authorization"), "{up}");
    assert!(!up.contains("x-execution-token"), "{up}");
    assert!(h.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn service_private_allowlist_does_not_apply_to_vm() {
    let h = vm_harness(|c| {
        c.private_allowlist.insert("127.0.0.1:80".into());
    })
    .await;
    let (status, text) = raw(h.vm, &vm_get("GET", "http://127.0.0.1/", "")).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"destination_private"}"#));
}

#[tokio::test]
async fn deny_and_allow_lists_are_honoured() {
    let h = vm_harness(|c| {
        c.vm.denylist = HostList::parse("bad.test").unwrap();
        c.vm.allowlist = HostList::parse("up.test,bad.test").unwrap();
    })
    .await;
    let cases = [
        (
            vm_get("GET", "http://BAD.test./", ""),
            403,
            "destination_denied",
        ),
        (connect_req("bad.test:443"), 403, "destination_denied"),
        (
            vm_get("GET", "http://other.test/", ""),
            403,
            "destination_not_allowed",
        ),
        (vm_get("GET", &format!("http://{UP}/"), ""), 200, "ok"),
    ];
    for (req, want, body) in cases {
        let (status, text) = raw(h.vm, &req).await;
        assert_eq!(status, want, "{text}");
        assert!(text.contains(body), "{text}");
    }
}

#[tokio::test]
async fn missing_or_invalid_preamble_closes_without_http() {
    let h = vm_harness(|_| {}).await;
    let plain = format!("GET http://{UP}/ HTTP/1.1\r\nHost: x\r\n\r\n");
    let bad = format!("MAGNET-VM 1 lower\r\n{plain}");
    for req in [plain, bad] {
        let (status, text) = raw(h.vm, &req).await;
        assert_eq!((status, text.as_str()), (0, ""));
    }
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn idle_keep_alive_on_service_listener_is_closed() {
    let h = start_cfg(true, |c| c.idle_timeout = IDLE).await;
    let started = tokio::time::Instant::now();
    let mut s = TcpStream::connect(h.proxy).await.unwrap();
    let req = "GET http://other.test/ HTTP/1.1\r\nHost: x\r\n\r\n";
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let read = tokio::time::timeout(IDLE_GUARD, s.read_to_end(&mut buf)).await;
    assert!(read.is_ok(), "keep-alive connection was not closed");
    assert!(String::from_utf8_lossy(&buf).starts_with("HTTP/1.1 403"));
    assert!(started.elapsed() >= IDLE);
}

/// Upstream that sends a chunked 200, then one 1-byte chunk every `gap`,
/// `chunks` times, then ends the body cleanly.
async fn trickle_server(chunks: usize, gap: Duration) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let _ = s.read(&mut [0u8; 1024]).await;
        let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        s.write_all(head.as_bytes()).await.unwrap();
        for _ in 0..chunks {
            s.write_all(b"1\r\nx\r\n").await.unwrap();
            tokio::time::sleep(gap).await;
        }
        let _ = s.write_all(b"0\r\n\r\n").await;
    });
    addr
}

async fn trickle_get(chunks: usize, gap: Duration, tweak: impl FnOnce(&mut ProxyConfig)) -> String {
    let up = trickle_server(chunks, gap).await;
    let h = vm_harness(move |c| {
        c.vm_test_route = Some((UP.into(), up));
        tweak(c);
    })
    .await;
    raw(h.vm, &vm_get("GET", &format!("http://{UP}/"), ""))
        .await
        .1
}

#[tokio::test]
async fn vm_plain_body_over_service_cap_is_relayed_in_full() {
    let chunk = format!("10000\r\n{}\r\n", "a".repeat(0x10000));
    let chunked = format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{}0\r\n\r\n",
        chunk.repeat(BIG / 0x10000)
    );
    let sized = http_response("200 OK", "", &"a".repeat(BIG));
    for reply in [sized, chunked] {
        let (upstream, log) = fake_server(move |_: &str| reply.clone()).await;
        let h = launch(upstream, log, true, move |c| {
            c.lookup = MapLookup::of(&[(UP, PUBLIC_IP)]);
            c.vm_test_route = Some((UP.into(), upstream));
        })
        .await;
        let (status, text) = raw(h.vm, &vm_get("GET", &format!("http://{UP}/"), "")).await;
        assert_eq!(status, 200);
        assert!(
            text.matches('a').count() >= BIG,
            "body truncated: {}",
            text.len()
        );
    }
}

#[tokio::test]
async fn vm_max_response_bytes_refuses_larger_content_length() {
    let (upstream, log) = fake_server(|_: &str| http_response("200 OK", "", "0123456789")).await;
    let h = launch(upstream, log, true, move |c| {
        c.lookup = MapLookup::of(&[(UP, PUBLIC_IP)]);
        c.vm_test_route = Some((UP.into(), upstream));
        c.vm.max_response_bytes = Some(5);
    })
    .await;
    let (status, text) = raw(h.vm, &vm_get("GET", &format!("http://{UP}/"), "")).await;
    assert_eq!(status, 502, "{text}");
    assert!(text.contains(r#"{"reason":"response_too_large"}"#));
}

#[tokio::test(start_paused = true)]
async fn vm_plain_body_stalling_past_idle_ends_in_body_error() {
    let started = tokio::time::Instant::now();
    let text = trickle_get(1, Duration::from_secs(3600), |c| {
        c.upstream_timeout = Duration::from_secs(3600);
        c.vm.tunnel_idle = Duration::from_millis(200);
    })
    .await;
    assert!(text.contains("\r\nx\r\n"), "{text}");
    assert!(
        !text.ends_with("0\r\n\r\n"),
        "clean end of a stalled body: {text}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test(start_paused = true)]
async fn vm_plain_body_with_steady_chunks_outlives_total_budget() {
    let text = trickle_get(6, Duration::from_millis(100), |c| {
        c.upstream_timeout = Duration::from_millis(300);
        c.vm.tunnel_idle = Duration::from_millis(200);
    })
    .await;
    assert_eq!(text.matches("1\r\nx\r\n").count(), 6, "{text}");
    assert!(text.ends_with("0\r\n\r\n"), "{text}");
}

thread_local! {
    static THREAD_LOG: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Writes log output into the current thread's buffer. The test runtime is
/// single-threaded, so the proxy tasks it spawns log into the test's buffer.
struct ThreadLog;

impl io::Write for ThreadLog {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        THREAD_LOG.with(|l| l.borrow_mut().extend_from_slice(b));
        Ok(b.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Installs a global subscriber once. A scoped `set_default` is not enough:
/// with a single registered dispatcher, tracing caches callsite interest from
/// whichever test thread hits the callsite first.
pub(super) fn capture_logs() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let sub = tracing_subscriber::fmt()
            .with_writer(|| ThreadLog)
            .with_ansi(false)
            .finish();
        tracing::subscriber::set_global_default(sub).expect("no other global subscriber");
    });
}

pub(super) fn captured() -> String {
    THREAD_LOG.with(|l| String::from_utf8_lossy(&l.borrow()).into_owned())
}

#[tokio::test]
async fn one_decision_line_per_request_without_path_or_query() {
    capture_logs();
    let h = vm_harness(|_| {}).await;
    let port = h.upstream.port();
    let svc = format!(
        "GET http://127.0.0.1:{port}/svc-path?q=hidden HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"
    );
    assert_eq!(raw(h.proxy, &svc).await.0, 200);
    let vm = vm_get("POST", &format!("http://{UP}/vm-path?q=hidden"), "");
    assert_eq!(raw(h.vm, &vm).await.0, 403);
    let text = captured();
    let lines: Vec<&str> = text
        .lines()
        .filter(|l| l.contains("egress.decision"))
        .collect();
    assert_eq!(lines.len(), 2, "{text}");
    assert!(lines[0].contains("decision=\"allow\"") && lines[0].contains("caller=\"service\""));
    assert!(lines[1].contains("reason=\"method_not_allowed\"") && lines[1].contains("VM01"));
    for bad in ["svc-path", "vm-path", "hidden"] {
        assert!(!text.contains(bad), "{text}");
    }
}

/// New settings only; the pre-existing ones are covered in `proxy_tests`.
#[test]
fn idle_timeout_and_vm_config_are_read_from_vars() {
    let c = ProxyConfig::from_vars(&|_| None).unwrap();
    assert_eq!(c.idle_timeout, Duration::from_secs(60));
    assert!(c.vm.port.is_none() && c.vm_private_allowlist.is_empty());
    let vars = [
        ("EGRESS_IDLE_TIMEOUT_MS", "250"),
        ("EGRESS_VM_PROXY_PORT", "4213"),
        ("EGRESS_VM_PRIVATE_HOST_ALLOWLIST", "Magnet.Home.Arpa:443"),
    ];
    let get = |k: &str| {
        vars.iter()
            .find(|(n, _)| *n == k)
            .map(|(_, v)| (*v).to_string())
    };
    let c = ProxyConfig::from_vars(&get).unwrap();
    assert_eq!(
        (c.idle_timeout, c.vm.port),
        (Duration::from_millis(250), Some(4213))
    );
    assert_eq!(
        c.vm_private_allowlist,
        ["magnet.home.arpa:443".to_string()].into()
    );
    let service_only =
        |k: &str| (k == "EGRESS_PRIVATE_HOST_ALLOWLIST").then(|| "a.test:443".into());
    assert!(ProxyConfig::from_vars(&service_only)
        .unwrap()
        .vm_private_allowlist
        .is_empty());
    let bad =
        |k: &str| (k == "EGRESS_VM_PRIVATE_HOST_ALLOWLIST").then(|| "magnet.home.arpa".into());
    let Err(err) = ProxyConfig::from_vars(&bad) else {
        panic!("malformed value must fail startup");
    };
    assert!(err.contains("EGRESS_VM_PRIVATE_HOST_ALLOWLIST"), "{err}");
    let zero = |k: &str| (k == "EGRESS_IDLE_TIMEOUT_MS").then(|| "0".to_string());
    assert!(ProxyConfig::from_vars(&zero).is_err());
}

/// Fake DNS: [`UP`] is public, [`LISTED`] and [`OTHER`] share one private address.
fn private_dns(c: &mut ProxyConfig, listed: &str) {
    c.lookup = MapLookup::of(&[(UP, PUBLIC_IP), (LISTED, PRIVATE_IP), (OTHER, PRIVATE_IP)]);
    c.vm_private_allowlist.insert(listed.into());
}

fn assert_private(reply: &(u16, String)) {
    assert_eq!(reply.0, 403, "{}", reply.1);
    assert!(
        reply.1.contains(r#"{"reason":"destination_private"}"#),
        "{}",
        reply.1
    );
}

#[tokio::test]
async fn listed_private_host_is_tunnelled_and_only_that_host_port() {
    let h = echo_harness(|c| {
        private_dns(c, "magnet.home.arpa:443");
        let (_, echo) = c.vm_test_route.take().unwrap();
        c.vm_test_route = Some((LISTED.into(), echo));
    })
    .await;
    let (mut s, head) = guest_connect(h.vm, PREAMBLE, LISTED).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    s.write_all(b"ping").await.unwrap();
    let mut back = [0u8; 4];
    s.read_exact(&mut back).await.unwrap();
    assert_eq!(&back, b"ping");
    for target in [OTHER, PRIVATE_IP] {
        assert_private(&raw(h.vm, &connect_req(&format!("{target}:443"))).await);
    }
    let allow: HashSet<String> = ["magnet.home.arpa:443".to_string()].into();
    assert!(is_private_listed(&allow, "MAGNET.home.arpa", 443));
    for (host, port) in [
        (LISTED, 80),
        (OTHER, 443),
        (PRIVATE_IP, 443),
        ("x.magnet.home.arpa", 443),
    ] {
        assert!(!is_private_listed(&allow, host, port), "{host}:{port}");
    }
}

/// Shows a listed name is forwarded end to end and other names and the IP
/// literal are refused. `vm_test_route` pins both clients to the upstream, so
/// this does not show the allowlist's effect: that is pinned by
/// `vm_egress_uses_only_the_vm_private_allowlist` and by `proxy_tests`
/// (`allowlisted_private_host_port_is_reachable`,
/// `name_resolving_to_private_address_is_refused`,
/// `allowlist_does_not_cover_other_ports`).
#[tokio::test]
async fn listed_private_host_is_forwarded_for_plain_get_and_only_that_host_port() {
    let h = vm_harness(|c| {
        private_dns(c, "magnet.home.arpa:80");
        let (_, up) = c.vm_test_route.take().unwrap();
        c.vm_test_route = Some((LISTED.into(), up));
    })
    .await;
    let (status, text) = raw(h.vm, &vm_get("GET", &format!("http://{LISTED}/x"), "")).await;
    assert_eq!(status, 200, "{text}");
    for url in [format!("http://{OTHER}/"), format!("http://{PRIVATE_IP}/")] {
        assert_private(&raw(h.vm, &vm_get("GET", &url, "")).await);
    }
    assert_private(&raw(h.vm, &connect_req(&format!("{LISTED}:443"))).await);
}

#[tokio::test]
async fn service_private_allowlist_alone_does_not_open_listed_name() {
    let h = echo_harness(|c| {
        private_dns(c, "unrelated.test:443");
        c.private_allowlist.insert("magnet.home.arpa:443".into());
        c.private_allowlist.insert("magnet.home.arpa:80".into());
    })
    .await;
    assert_private(&raw(h.vm, &connect_req(&format!("{LISTED}:443"))).await);
    assert_private(&raw(h.vm, &vm_get("GET", &format!("http://{LISTED}/"), "")).await);
}

#[tokio::test]
async fn guard_gate_still_runs_for_listed_host_in_enforce_mode() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let gate = guard.gate();
    let h = echo_harness(move |c| {
        private_dns(c, "magnet.home.arpa:443");
        let (_, echo) = c.vm_test_route.take().unwrap();
        c.vm_test_route = Some((LISTED.into(), echo));
        c.vm.gate_mode = GateMode::Enforce;
        c.vm.gate = Some(gate);
    })
    .await;
    let head = format!("MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT {AGENT}\r\n");
    let req =
        format!("{head}CONNECT {LISTED}:443 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    let (status, text) = raw(h.vm, &req).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"approval_required"}"#), "{text}");
    assert!(FakeGuard::count(&guard.checks) >= 1);
    guard.answer(Reply::Say(ALLOW));
    let (_s, resp) = guest_connect(h.vm, &head, LISTED).await;
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
}

#[test]
fn vm_egress_uses_only_the_vm_private_allowlist() {
    let mut config = ProxyConfig::default();
    config
        .vm_private_allowlist
        .insert("magnet.home.arpa:80".into());
    config
        .private_allowlist
        .insert("service-only.test:80".into());
    let state = ProxyState::with_config(
        Arc::new(KeyState::new()),
        Arc::new(NoCredentials),
        HashSet::new(),
        config,
    );
    let allow = &state.vm.egress.private_allowlist;
    let route = |url: &str| check_destination(&url.parse().unwrap(), allow);
    assert_eq!(route("http://magnet.home.arpa/"), Ok(Route::Allowlisted));
    assert_eq!(route("http://service-only.test/"), Ok(Route::Public));
    assert_eq!(route("http://magnet.home.arpa:8080/"), Ok(Route::Public));
}
