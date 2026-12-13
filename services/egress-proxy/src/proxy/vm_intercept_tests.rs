//! Interception end to end: a guest client pinned to the test CA, the proxy,
//! and a local TLS upstream whose own CA only the proxy's egress client trusts.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use token_verify::keys::KeyState;
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::client::TlsStream;

use super::vm_tests::{capture_logs, captured};
use super::{serve_vm, ProxyConfig, ProxyState};
use crate::credentials::{CredError, CredentialStore};
use crate::credentials_tests::{header_store, FakeStore};
use crate::test_util::{http_response, test_config, Log, MapLookup};
use crate::vm::ca_tests::{exchange, guest_connect, guest_tls, test_vm_ca, tls_upstream};
use crate::vm::policy::HostList;

pub(super) const UP: &str = "up.test";
const V1: &str = "MAGNET-VM 1 VM01\r\n";
pub(super) const V2: &str = "MAGNET-VM 2 VM01 u1\r\n";
/// A connection of the owner's VM that names the agent the fake store's default route lists.
pub(super) const V2_AGENT: &str =
    "MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW\r\n";
pub(super) const HANDLE: &str = "user.gh";
/// Obvious fake credential value.
pub(super) const FAKE_SECRET: &str = "Bearer fake-secret-value";
/// Lower-case part of [`FAKE_SECRET`] to look for in upstream requests.
pub(super) const FAKE_SECRET_LOWER: &str = "bearer fake-secret-value";
pub(super) const MISMATCH: &str = r#"{"reason":"credential_host_mismatch"}"#;
pub(super) const SPOOFY_GET: &str = "GET /repo.git/info/refs?service=upload HTTP/1.1\r\nHost: evil.test\r\n\
    Connection: close\r\nAuthorization: Bearer client-supplied\r\n\
    Proxy-Authorization: Basic client-proxy\r\nX-Execution-Token: client-token\r\nCookie: vm=1\r\n\r\n";

pub(super) fn store_pinned_to(host: Option<&str>) -> FakeStore {
    FakeStore::new(UP, HANDLE, FAKE_SECRET, host)
}

pub(super) struct Rig<S = FakeStore> {
    pub(super) vm: SocketAddr,
    pub(super) log: Log,
    pub(super) store: Arc<S>,
    /// Trusted by the guest for intercepted connections.
    pub(super) proxy_root: String,
    /// The upstream's own root: what a guest sees through an opaque tunnel.
    upstream_root: String,
}

pub(super) fn default_reply() -> String {
    let headers = format!("X-Leak: {FAKE_SECRET}\r\nX-Ok: yes\r\n");
    http_response("200 OK", &headers, "ok")
}

pub(super) async fn rig_with<S: CredentialStore + 'static>(
    reply: String,
    store: S,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> Rig<S> {
    let (upstream, log, upstream_root) = tls_upstream(UP, reply).await;
    let (ca, proxy_root) = test_vm_ca();
    let mut config = test_config(upstream);
    config.lookup = MapLookup::of(&[(UP, "93.184.216.34")]);
    config.vm_test_route = Some((UP.into(), upstream));
    config.vm_test_upstream_root = Some(upstream_root.clone().into_bytes());
    config.vm.ca = Some(Arc::new(ca));
    tweak(&mut config);
    let store = Arc::new(store);
    let vm = start_proxy(store.clone(), config).await;
    Rig {
        vm,
        log,
        store,
        proxy_root,
        upstream_root,
    }
}

async fn start_proxy(store: Arc<dyn CredentialStore>, config: ProxyConfig) -> SocketAddr {
    let keys = Arc::new(KeyState::new());
    let state = ProxyState::with_config(keys, store, HashSet::new(), config);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let vm = listener.local_addr().unwrap();
    tokio::spawn(serve_vm(listener, Arc::new(state)));
    vm
}

pub(super) async fn rig() -> Rig {
    rig_with(default_reply(), store_pinned_to(Some(UP)), |_| {}).await
}

pub(super) async fn rig_cfg(tweak: impl FnOnce(&mut ProxyConfig)) -> Rig {
    rig_with(default_reply(), store_pinned_to(Some(UP)), tweak).await
}

pub(super) async fn connect(vm: SocketAddr, preamble: &str) -> (TcpStream, String) {
    guest_connect(vm, preamble, UP).await
}

async fn tls_to(s: TcpStream, root: &str) -> std::io::Result<TlsStream<TcpStream>> {
    guest_tls(s, root, UP).await
}

/// TLS over a connected stream, pinned to `root`, for tests that keep it open.
pub(super) async fn tls_over(s: TcpStream, root: &str) -> TlsStream<TcpStream> {
    tls_to(s, root).await.expect("guest trusts the certificate")
}

pub(super) async fn through(vm: SocketAddr, preamble: &str, root: &str, request: &str) -> String {
    let (s, head) = connect(vm, preamble).await;
    assert_status(&head, 200);
    let mut tls = tls_to(s, root).await.expect("guest trusts the certificate");
    exchange(&mut tls, request).await
}

/// [`through`] for an intercepted connection.
pub(super) async fn intercepted<S>(r: &Rig<S>, request: &str) -> String {
    through(r.vm, V2_AGENT, &r.proxy_root, request).await
}

fn post(framing: &str, body: &str) -> String {
    format!(
        "POST /git-receive-pack HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n{framing}\r\n{body}"
    )
}

pub(super) fn seen(log: &Log) -> Vec<String> {
    let requests = log.lock().unwrap();
    requests.iter().map(|r| r.to_ascii_lowercase()).collect()
}

pub(super) fn assert_status(text: &str, code: u16) {
    assert!(
        text.starts_with(&format!("HTTP/1.1 {code}")),
        "{code}: {text}"
    );
}

pub(super) fn assert_has(text: &str, part: impl AsRef<str>) {
    assert!(text.contains(part.as_ref()), "{}: {text}", part.as_ref());
}

pub(super) fn assert_lacks(text: &str, parts: &[&str]) {
    for part in parts {
        assert!(!text.contains(part), "{part}: {text}");
    }
}

fn seen_count(log: &Log) -> usize {
    log.lock().unwrap().len()
}

fn index_reads(r: &Rig) -> usize {
    r.store.index_reads.load(Ordering::SeqCst)
}

#[tokio::test]
async fn v2_host_with_secret_is_intercepted_and_injected() {
    let r = rig().await;
    let text = intercepted(&r, SPOOFY_GET).await;
    assert_status(&text, 200);
    assert!(text.to_ascii_lowercase().contains("x-ok: yes"), "{text}");
    assert!(!text.contains("fake-secret-value"), "{text}");
    let up = seen(&r.log);
    assert_eq!(up.len(), 1, "{up:?}");
    let up = &up[0];
    assert_has(up, "get /repo.git/info/refs?service=upload http/1.1");
    assert_has(up, format!("authorization: {FAKE_SECRET_LOWER}"));
    assert_has(up, format!("host: {UP}"));
    assert_has(up, "cookie: vm=1");
    assert_lacks(
        up,
        &[
            "client-supplied",
            "client-proxy",
            "client-token",
            "evil.test",
        ],
    );
}

/// With another injected header nothing overwrites `Authorization`, so only
/// the stripping can keep the client's value from upstream.
#[tokio::test]
async fn client_authorization_is_stripped_when_the_record_injects_another_header() {
    let mut store = store_pinned_to(Some(UP));
    store.record_header = "X-Api-Key";
    let r = rig_with(default_reply(), store, |_| {}).await;
    assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
    let up = &seen(&r.log)[0];
    assert_has(up, format!("x-api-key: {FAKE_SECRET_LOWER}"));
    assert_lacks(up, &["authorization", "client-supplied"]);
}

#[tokio::test]
async fn guest_pinned_to_another_ca_refuses_the_leaf_and_alpn_is_http1() {
    let r = rig().await;
    let (s, _) = connect(r.vm, V2_AGENT).await;
    assert!(tls_to(s, &r.upstream_root).await.is_err());
    let (s, _) = connect(r.vm, V2_AGENT).await;
    let tls = tls_to(s, &r.proxy_root).await.unwrap();
    assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"http/1.1"[..]));
    assert_eq!(seen_count(&r.log), 0);
}

#[tokio::test]
async fn request_target_authority_cannot_leave_the_connect_host() {
    let r = rig().await;
    let req = "GET https://evil.test/x HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n";
    assert_status(&intercepted(&r, req).await, 200);
    let up = seen(&r.log);
    assert!(up[0].starts_with("get /x http/1.1") && up[0].contains(&format!("host: {UP}")));
    let inner = "CONNECT evil.test:443 HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n";
    assert_status(&intercepted(&r, inner).await, 405);
    assert_eq!(seen_count(&r.log), 1);
}

/// An opaque tunnel: the guest sees the upstream's own certificate, its own
/// headers reach upstream untouched and nothing is injected or scrubbed.
pub(super) async fn assert_opaque(r: &Rig, preamble: &str) {
    let text = through(r.vm, preamble, &r.upstream_root, SPOOFY_GET).await;
    assert_has(&text, FAKE_SECRET);
    let up = seen(&r.log);
    let up = up.last().unwrap();
    assert_has(up, "authorization: bearer client-supplied");
    assert_lacks(up, &["fake-secret-value"]);
}

#[tokio::test]
async fn opaque_tunnels_v1_caller_host_without_secret_and_interception_off() {
    let r = rig().await;
    assert_opaque(&r, V1).await;
    assert_eq!(index_reads(&r), 0, "v1 has no user");

    let r = rig().await;
    r.store.index.lock().unwrap().clear();
    assert_opaque(&r, V2).await;
    assert_eq!(index_reads(&r), 1, "index miss");

    let r = rig_cfg(|c| c.vm.ca = None).await;
    assert_opaque(&r, V2).await;
    assert_eq!(index_reads(&r), 0, "interception off");
}

#[tokio::test]
async fn configured_ca_without_vault_tunnels_instead_of_refusing() {
    let r = rig_cfg(|c| assert!(c.disable_interception())).await;
    assert_opaque(&r, V2).await;
    assert_eq!(index_reads(&r), 0, "no Vault, no index read");
}

#[tokio::test]
async fn vault_error_on_index_refuses_and_is_not_cached() {
    let r = rig().await;
    let index = || r.store.index.lock().unwrap();
    let good = index()
        .insert(UP.into(), Err(CredError::Unavailable))
        .unwrap();
    let (_s, head) = connect(r.vm, V2_AGENT).await;
    assert_status(&head, 502);
    assert_eq!(seen_count(&r.log), 0);
    index().insert(UP.into(), good);
    assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
}

#[tokio::test]
async fn refused_connect_never_reads_the_index() {
    let r = rig_cfg(|c| c.vm.denylist = HostList::parse(UP).unwrap()).await;
    let (_s, head) = connect(r.vm, V2_AGENT).await;
    assert_status(&head, 403);
    assert_eq!(index_reads(&r), 0);
}

#[tokio::test]
async fn vm_record_pinned_elsewhere_unpinned_or_env_pinned_elsewhere_is_refused() {
    let wrong_env = |c: &mut ProxyConfig| {
        c.cred_pins.insert(HANDLE.into(), "other.test".into());
    };
    let rigs = [
        rig_with(default_reply(), store_pinned_to(Some("other.test")), |_| {}).await,
        rig_with(default_reply(), store_pinned_to(None), |_| {}).await,
        rig_cfg(wrong_env).await,
    ];
    for r in rigs {
        let text = intercepted(&r, SPOOFY_GET).await;
        assert_status(&text, 403);
        assert_has(&text, MISMATCH);
        assert_eq!(seen_count(&r.log), 0);
    }
}

#[tokio::test]
async fn vm_record_naming_a_blocked_header_is_refused_before_upstream() {
    for name in ["HoSt", "PrOxY-Custom"] {
        let store = header_store(Some(name), UP).await;
        let r = rig_with(default_reply(), store, |_| {}).await;
        let text = intercepted(&r, SPOOFY_GET).await;
        assert_status(&text, 502);
        assert_has(&text, r#"{"reason":"credential_unavailable"}"#);
        assert_eq!(seen_count(&r.log), 0, "{name}");
    }
}

#[tokio::test]
async fn post_body_is_forwarded_sized_and_chunked() {
    let r = rig().await;
    let body = "0009want refs\n";
    let sized = post(&format!("Content-Length: {}\r\n", body.len()), body);
    assert_status(&intercepted(&r, &sized).await, 200);
    let framed = format!("{:x}\r\n{body}\r\n0\r\n\r\n", body.len());
    let chunked = post("Transfer-Encoding: chunked\r\n", &framed);
    assert_status(&intercepted(&r, &chunked).await, 200);
    let up = seen(&r.log);
    assert_has(&up[0], format!("content-length: {}", body.len()));
    assert!(
        !up[0].contains("transfer-encoding") && up[0].ends_with(body),
        "{}",
        up[0]
    );
    assert!(
        up[1].contains("transfer-encoding: chunked") && up[1].contains(body),
        "{}",
        up[1]
    );
}

#[tokio::test]
async fn post_over_the_cap_is_refused() {
    let r = rig_cfg(|c| {
        c.vm.max_request_bytes = 4;
        c.vm.tunnel_idle = Duration::from_secs(2);
    })
    .await;
    // Head only: just the declared size can answer, not the streamed count.
    let sized = post("Content-Length: 5\r\n", "");
    assert_status(&intercepted(&r, &sized).await, 413);
    assert_eq!(seen_count(&r.log), 0, "declared size: no request");
    let at_cap = post("Content-Length: 4\r\n", "1234");
    assert_status(&intercepted(&r, &at_cap).await, 200);
    let chunked = post("Transfer-Encoding: chunked\r\n", "5\r\n12345\r\n0\r\n\r\n");
    let text = intercepted(&r, &chunked).await;
    assert_status(&text, 413);
    assert!(seen(&r.log).iter().all(|req| !req.contains("12345")));
}

#[tokio::test]
async fn redirect_is_returned_unchanged() {
    let reply = http_response("302 Found", "Location: https://elsewhere.test/x\r\n", "");
    let r = rig_with(reply, store_pinned_to(Some(UP)), |_| {}).await;
    let text = intercepted(&r, SPOOFY_GET).await;
    assert_status(&text, 302);
    assert_has(&text, "https://elsewhere.test/x");
    assert_eq!(seen_count(&r.log), 1);
}

#[tokio::test]
async fn intercepted_bytes_spend_the_per_vm_budget() {
    let reply = http_response("200 OK", "", "0123456789");
    let store = store_pinned_to(Some(UP));
    let down = rig_with(reply, store, |c| c.vm.daily_bytes_per_vm = 10).await;
    assert_status(&intercepted(&down, SPOOFY_GET).await, 200);
    let (_s, head) = connect(down.vm, V2_AGENT).await;
    assert_status(&head, 429);

    let up = rig_cfg(|c| c.vm.daily_bytes_per_vm = 3).await;
    let text = intercepted(&up, &post("Content-Length: 5\r\n", "12345")).await;
    assert_status(&text, 429);
    assert!(seen(&up.log).iter().all(|req| !req.contains("12345")));
}

#[tokio::test]
async fn one_decision_per_request_with_the_handle_and_nothing_secret() {
    capture_logs();
    let r = rig().await;
    assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
    assert_has(&seen(&r.log)[0], "fake-secret-value");
    let logs = captured();
    let is_line = |l: &&str| l.contains("egress.decision") && l.contains(HANDLE);
    let lines: Vec<&str> = logs.lines().filter(is_line).collect();
    assert_eq!(lines.len(), 1, "{logs}");
    let fields = [
        "caller=\"vm\"",
        "VM01",
        UP,
        "method=GET",
        "status=200",
        "reason=\"ok\"",
    ];
    for field in fields {
        assert_has(lines[0], field);
    }
    let banned = ["fake-secret-value", "client-supplied", "repo.git", "upload"];
    assert_lacks(&logs, &banned);
    assert_lacks(&logs, &["vm=1"]);
}

/// Upload neither moving nor answered: bounded by the VM idle time, not the
/// 20 s service budget a long push would never fit.
#[tokio::test(start_paused = true)]
async fn stalled_upload_times_out_after_idle() {
    let r = rig_cfg(|c| {
        c.upstream_timeout = Duration::from_millis(1);
        c.vm.tunnel_idle = Duration::from_mins(1);
    })
    .await;
    let (s, _) = connect(r.vm, V2_AGENT).await;
    let mut tls = tls_to(s, &r.proxy_root).await.unwrap();
    let started = tokio::time::Instant::now();
    let text = exchange(&mut tls, &post("Content-Length: 10\r\n", "12345")).await;
    assert_status(&text, 504);
    assert!(
        started.elapsed() >= Duration::from_mins(1),
        "{:?}",
        started.elapsed()
    );
}
