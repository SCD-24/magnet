//! End-to-end proxy tests with a local upstream and in-memory credentials.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::CertificateDer;
use token_verify::keys::KeyState;
use tokio::net::TcpListener;

use crate::credentials_tests::FakeStore;
use crate::proxy::{serve_vm, ProxyConfig, ProxyState, EXTRA_CA_ENV};
use crate::test_util::{
    http_response, launch, raw, silent_server, start, start_cfg, start_with, test_config, Harness,
    Log, MapLookup,
};
use crate::vm::ca_tests::{exchange, guest_connect, guest_tls, test_vm_ca, tls_upstream};

#[tokio::test]
async fn valid_token_forwards_with_injected_credential() {
    let h = start(true).await;
    let req = h.get(Some(&h.token("j1", "u1", 1)));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 200, "{text}");
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(up.contains("authorization: bearer sekret"));
    assert!(!up.contains("caller-auth"));
    assert!(!up.contains("x-execution-token"));
    assert!(!text.contains("sekret"));
    assert!(text.to_ascii_lowercase().contains("x-ok: yes"));
}

#[tokio::test]
async fn replay_is_refused() {
    let h = start(true).await;
    let req = h.get(Some(&h.token("j2", "u1", 1)));
    assert_eq!(raw(h.proxy, &req).await.0, 200);
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403);
    assert!(text.contains(r#"{"reason":"token_replayed"}"#));
    assert_eq!(h.log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn credential_of_another_user_is_refused() {
    let h = start(true).await;
    let req = h.get(Some(&h.token("j3", "u2", 1)));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403);
    assert!(text.contains("credential_not_owned"));
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn tokenless_allowlisted_get_has_no_credentials() {
    let h = start(true).await;
    let (status, _) = raw(h.proxy, &h.get(None)).await;
    assert_eq!(status, 200);
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(!up.contains("authorization"));
}

#[tokio::test]
async fn tokenless_strips_cookie_and_connection_nominated_headers() {
    let h = start(true).await;
    let url = format!("http://127.0.0.1:{}/v1/x", h.upstream.port());
    let req = format!(
        "GET {url} HTTP/1.1\r\nHost: x\r\nConnection: close, X-Req-Hop\r\n\
         Cookie: sid=1\r\nX-Req-Hop: v\r\n\r\n"
    );
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 200);
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(!up.contains("cookie"));
    assert!(!up.contains("x-req-hop"));
    let lower = text.to_ascii_lowercase();
    assert!(!lower.contains("x-resp-hop"));
    assert!(lower.contains("x-ok: yes"));
}

#[tokio::test]
async fn tokenless_refusals() {
    let h = start(true).await;
    let url = format!("http://127.0.0.1:{}/v1/x", h.upstream.port());
    let tail = "Host: x\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
    let post = format!("POST {url} HTTP/1.1\r\n{tail}");
    let other = "GET http://example.invalid/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    for req in [post.as_str(), other] {
        let (status, text) = raw(h.proxy, req).await;
        assert_eq!(status, 403);
        assert!(text.contains("token_missing"));
    }
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn connect_and_relative_uri_are_rejected() {
    let h = start(true).await;
    let connect = "CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    assert_eq!(raw(h.proxy, connect).await.0, 405);
    let rel = "GET /v1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    assert_eq!(raw(h.proxy, rel).await.0, 400);
}

#[tokio::test]
async fn no_key_set_fails_closed() {
    let h = start(false).await;
    let req = h.get(Some(&h.token("j4", "u1", 1)));
    let (status, text) = raw(h.proxy, &req).await;
    assert_eq!(status, 403);
    assert!(text.contains("token_invalid"));
    assert!(h.log.lock().unwrap().is_empty());
}

// ---- public-only destinations (#329) ----

fn no_private(c: &mut ProxyConfig) {
    c.private_allowlist.clear();
}

#[tokio::test]
async fn private_ip_literal_is_refused_without_upstream_request() {
    let h = start_cfg(true, no_private).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("p1", "u1", 1)))).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"destination_private"}"#));
    assert!(h.log.lock().unwrap().is_empty());
    assert!(
        h.calls.lock().unwrap().len() <= 1,
        "credential read at most"
    );
}

#[tokio::test]
async fn tokenless_allowlisted_private_get_is_refused() {
    let h = start_cfg(true, no_private).await;
    let (status, text) = raw(h.proxy, &h.get(None)).await;
    assert_eq!(status, 403);
    assert!(text.contains("destination_private"));
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn alternate_ip_spellings_and_localhost_are_refused() {
    let h = start_cfg(true, no_private).await;
    for (i, host) in [
        "0x7f000001",
        "2130706433",
        "127.1",
        "localhost",
        "a.localhost",
    ]
    .iter()
    .enumerate()
    {
        let tok = h.token_with(&format!("alt{i}"), "u1", 1, |c| c.dst.host = (*host).into());
        let (status, text) = raw(h.proxy, &h.get_at(host, "/v1/x", &tok)).await;
        assert_eq!(status, 403, "{host}: {text}");
        assert!(text.contains("destination_private"), "{host}: {text}");
    }
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn name_resolving_to_private_address_is_refused() {
    let lookup = MapLookup::of(&[
        ("rebind.test", "127.0.0.1"),
        ("mixed.test", "8.8.8.8"),
        ("mixed.test", "10.0.0.5"),
        ("mapped.test", "::ffff:127.0.0.1"),
    ]);
    let h = start_cfg(true, |c| c.lookup = lookup).await;
    for (i, host) in ["rebind.test", "mixed.test", "mapped.test"]
        .iter()
        .enumerate()
    {
        let tok = h.token_with(&format!("dns{i}"), "u1", 1, |c| c.dst.host = (*host).into());
        let (status, text) = raw(h.proxy, &h.get_at(host, "/v1/x", &tok)).await;
        assert_eq!(status, 403, "{host}: {text}");
        assert!(text.contains("destination_private"), "{host}: {text}");
    }
    assert!(h.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn unresolvable_name_is_bad_gateway_not_private() {
    let h = start(true).await;
    let tok = h.token_with("nx", "u1", 1, |c| c.dst.host = "nx.test".into());
    let (status, text) = raw(h.proxy, &h.get_at("nx.test", "/v1/x", &tok)).await;
    assert_eq!(status, 502, "{text}");
    assert!(text.contains("upstream_unreachable"));
}

#[tokio::test]
async fn metadata_loopback_and_private_resolving_hosts_are_refused_untouched() {
    let lookup = MapLookup::of(&[("intranet.test", "10.0.0.5")]);
    let h = start_cfg(true, |c| {
        no_private(c);
        c.lookup = lookup;
    })
    .await;
    for (i, host) in ["169.254.169.254", "[::1]", "0x7f000001", "intranet.test"]
        .iter()
        .enumerate()
    {
        let tok = h.token_with(&format!("qa{i}"), "u1", 1, |c| c.dst.host = (*host).into());
        let (status, text) = raw(h.proxy, &h.get_at(host, "/v1/x", &tok)).await;
        assert_eq!(status, 403, "{host}: {text}");
        assert!(
            text.contains(r#"{"reason":"destination_private"}"#),
            "{host}: {text}"
        );
    }
    assert!(h.log.lock().unwrap().is_empty(), "upstream was contacted");
}

#[tokio::test]
async fn allowlisted_private_host_port_is_reachable() {
    let lookup = MapLookup::of(&[("internal.test", "127.0.0.1")]);
    let h = start_cfg(true, |c| c.lookup = lookup).await;
    let tok = h.token_with("al1", "u1", 1, |c| c.dst.host = "internal.test".into());
    let (status, text) = raw(h.proxy, &h.get_at("internal.test", "/v1/x", &tok)).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(h.log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn allowlist_does_not_cover_other_ports() {
    let h = start_cfg(true, |c| {
        c.private_allowlist = ["127.0.0.1:1".to_string()].into();
    })
    .await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("op", "u1", 1)))).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains("destination_private"));
    assert!(h.log.lock().unwrap().is_empty());
}

// ---- upstream timeout and response cap (#329) ----

#[tokio::test]
async fn silent_upstream_times_out_with_504() {
    let upstream = silent_server().await;
    let h = launch(upstream, Log::default(), true, |c| {
        c.upstream_timeout = Duration::from_millis(300);
    })
    .await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("to1", "u1", 1)))).await;
    assert_eq!(status, 504, "{text}");
    assert!(text.contains(r#"{"reason":"upstream_timeout"}"#));
}

#[tokio::test]
async fn proxy_answers_with_its_reason_before_a_longer_caller_deadline() {
    let upstream = silent_server().await;
    let h = launch(upstream, Log::default(), true, |c| {
        c.upstream_timeout = Duration::from_millis(200);
    })
    .await;
    let started = std::time::Instant::now();
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("to2", "u1", 1)))).await;
    let elapsed = started.elapsed();
    assert_eq!(status, 504, "{text}");
    assert!(text.contains(r#"{"reason":"upstream_timeout"}"#));
    // A caller deadline (proxy budget + margin) would be larger; the proxy answered well before.
    assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
}

#[tokio::test]
async fn content_length_over_cap_is_refused_before_body() {
    let reply = |_: &str| http_response("200 OK", "", "0123456789");
    let h = start_with(reply, true, |c| c.max_response_bytes = 5).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("cap1", "u1", 1)))).await;
    assert_eq!(status, 502, "{text}");
    assert!(text.contains(r#"{"reason":"response_too_large"}"#));
    assert!(!text.contains("0123456789"));
}

#[tokio::test]
async fn response_exactly_at_cap_is_relayed() {
    let reply = |_: &str| http_response("200 OK", "", "01234");
    let h = start_with(reply, true, |c| c.max_response_bytes = 5).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("cap2", "u1", 1)))).await;
    assert_eq!(status, 200, "{text}");
    // The credential's body is scrubbed on the way, so it is relayed chunked.
    assert!(text.ends_with("5\r\n01234\r\n0\r\n\r\n"), "{text}");
}

#[tokio::test]
async fn streamed_body_crossing_cap_is_aborted_not_truncated_cleanly() {
    let chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n\
                   8\r\nAAAAAAAA\r\n8\r\nBBBBBBBB\r\n0\r\n\r\n";
    let h = start_with(
        move |_: &str| chunked.to_string(),
        true,
        |c| {
            c.max_response_bytes = 10;
        },
    )
    .await;
    let (_, text) = raw(h.proxy, &h.get(Some(&h.token("cap3", "u1", 1)))).await;
    assert!(!text.contains("BBBB"), "bytes past the cap leaked: {text}");
    assert!(
        !text.ends_with("0\r\n\r\n"),
        "clean end of a capped body: {text}"
    );
}

// ---- credential host pinning (#329) ----

fn pin(handle: &str, host: &str) -> impl FnOnce(&mut ProxyConfig) {
    let (handle, host) = (handle.to_string(), host.to_string());
    move |c| {
        c.cred_pins.insert(handle, host);
    }
}

#[tokio::test]
async fn pinned_credential_on_other_host_is_refused_before_vault() {
    let h = start_cfg(true, pin("h", "api.example.com")).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("pin1", "u1", 1)))).await;
    assert_eq!(status, 403, "{text}");
    assert!(text.contains(r#"{"reason":"credential_host_mismatch"}"#));
    assert!(
        h.calls.lock().unwrap().is_empty(),
        "no credential store call"
    );
    assert!(h.log.lock().unwrap().is_empty());
    assert!(!text.contains("sekret"));
}

#[tokio::test]
async fn pin_mismatch_wins_over_ownership() {
    let h = start_cfg(true, pin("h", "api.example.com")).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("pin2", "u2", 1)))).await;
    assert_eq!(status, 403);
    assert!(text.contains("credential_host_mismatch"));
    assert!(h.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn pinned_credential_on_matching_host_is_still_read_and_injected() {
    let h = start_cfg(true, pin("h", "127.0.0.1")).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("pin3", "u1", 1)))).await;
    assert_eq!(status, 200, "{text}");
    let calls = h.calls.lock().unwrap().clone();
    assert_eq!(calls, vec![("u1".to_string(), "h".to_string())]);
    let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(up.contains("authorization: bearer sekret"));
}

#[tokio::test]
async fn unpinned_handles_are_unaffected() {
    let h = start_cfg(true, pin("other", "api.example.com")).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("pin4", "u1", 1)))).await;
    assert_eq!(status, 200, "{text}");
}

#[test]
fn cred_pins_parse_and_reject_malformed() {
    use crate::credentials::parse_cred_pins;
    let pins = parse_cred_pins(" gh = API.GitHub.com , slack=slack.com ,").unwrap();
    assert_eq!(pins.get("gh").map(String::as_str), Some("api.github.com"));
    assert_eq!(pins.len(), 2);
    assert!(parse_cred_pins("").unwrap().is_empty());
    for bad in [
        "gh", "gh=", "=host", "a b=host", "gh=a b", "a=b,a=c", "gh=a=b",
    ] {
        assert!(parse_cred_pins(bad).is_err(), "{bad}");
    }
}

#[test]
fn config_defaults_overrides_and_errors() {
    let none = |_: &str| None;
    let c = ProxyConfig::from_vars(&none).unwrap();
    assert_eq!(c.connect_timeout, Duration::from_secs(5));
    assert_eq!(c.upstream_timeout, Duration::from_secs(20));
    assert_eq!(c.max_response_bytes, 5 * 1024 * 1024);
    assert!(c.private_allowlist.is_empty() && c.cred_pins.is_empty());

    let vars: HashMap<&str, &str> = HashMap::from([
        ("EGRESS_CONNECT_TIMEOUT_MS", "100"),
        ("EGRESS_UPSTREAM_TIMEOUT_MS", "200"),
        ("EGRESS_MAX_RESPONSE_BYTES", "300"),
        ("EGRESS_PRIVATE_HOST_ALLOWLIST", "10.0.0.1:80"),
        ("EGRESS_CRED_HOST_PINS", "h=a.io"),
    ]);
    let c = ProxyConfig::from_vars(&|k| vars.get(k).map(ToString::to_string)).unwrap();
    assert_eq!(c.connect_timeout, Duration::from_millis(100));
    assert_eq!(c.upstream_timeout, Duration::from_millis(200));
    assert_eq!(c.max_response_bytes, 300);
    assert!(c.private_allowlist.contains("10.0.0.1:80"));
    assert_eq!(c.cred_pins.get("h").map(String::as_str), Some("a.io"));

    for (k, v) in [
        ("EGRESS_CONNECT_TIMEOUT_MS", "0"),
        ("EGRESS_UPSTREAM_TIMEOUT_MS", "abc"),
        ("EGRESS_MAX_RESPONSE_BYTES", "-1"),
        ("EGRESS_PRIVATE_HOST_ALLOWLIST", "10.0.0.1"),
        ("EGRESS_CRED_HOST_PINS", "broken"),
    ] {
        let get = |key: &str| (key == k).then(|| v.to_string());
        assert!(ProxyConfig::from_vars(&get).is_err(), "{k}={v}");
    }
}

const TLS_HOST: &str = "up.test";
const PRIVATE_TLS_HOST: &str = "internal.test";
const VM_V1: &str = "MAGNET-VM 1 VM01\r\n";
/// Names the agent the fake store's default route lists: a route with no agent is never used.
const VM_V2: &str = "MAGNET-VM 2 VM01 u1\r\nMAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW\r\n";
const FAKE_BEARER: &str = "Bearer fake-secret-value";

/// Runs `from_vars` with `EGRESS_EXTRA_CA_CERTS` set to a file holding
/// `contents` (`None`: a path with no file); the file lives in a private
/// temporary directory that is gone before returning.
fn config_with_extra_ca(contents: Option<&str>) -> Result<ProxyConfig, String> {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("extra-ca.pem");
    if let Some(contents) = contents {
        std::fs::write(&path, contents).unwrap();
    }
    let value = path.to_str().unwrap().to_owned();
    ProxyConfig::from_vars(&|k| (k == EXTRA_CA_ENV).then(|| value.clone()))
}

/// Tweak making every upstream client trust `root_pem` through the real setting.
fn trusting(root_pem: &str) -> impl FnOnce(&mut ProxyConfig) {
    let roots = config_with_extra_ca(Some(root_pem)).unwrap().extra_ca_roots;
    move |c| c.extra_ca_roots = roots
}

/// Proxy (token and VM plain listeners) in front of the TLS `upstream`, named
/// both `TLS_HOST` (VM route) and `PRIVATE_TLS_HOST` (allowlisted private).
async fn tls_harness(upstream: SocketAddr, log: Log, root: Option<&str>) -> Harness {
    launch(upstream, log, true, |c| {
        c.lookup = MapLookup::of(&[(TLS_HOST, "93.184.216.34"), (PRIVATE_TLS_HOST, "127.0.0.1")]);
        c.vm_test_route = Some((TLS_HOST.into(), upstream));
        if let Some(root) = root {
            trusting(root)(c);
        }
    })
    .await
}

async fn token_status(h: &Harness) -> u16 {
    let port = h.upstream.port();
    let token = h.token_with("t1", "u1", 1, |c| {
        c.dst.scheme = "https".into();
        c.dst.host = PRIVATE_TLS_HOST.into();
    });
    let req = format!(
        "GET https://{PRIVATE_TLS_HOST}:{port}/v1/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
         X-Execution-Token: {token}\r\n\r\n"
    );
    raw(h.proxy, &req).await.0
}

async fn vm_plain_status(h: &Harness) -> u16 {
    let req =
        format!("{VM_V1}GET https://{TLS_HOST}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    raw(h.vm, &req).await.0
}

/// Status line of a GET through an intercepted CONNECT to the TLS upstream.
async fn intercept_status(extra_ca: bool) -> String {
    let (upstream, _log, root) = tls_upstream(TLS_HOST, http_response("200 OK", "", "ok")).await;
    let (ca, proxy_root) = test_vm_ca();
    let mut config = test_config(upstream);
    config.lookup = MapLookup::of(&[(TLS_HOST, "93.184.216.34")]);
    config.vm_test_route = Some((TLS_HOST.into(), upstream));
    config.vm.ca = Some(Arc::new(ca));
    if extra_ca {
        trusting(&root)(&mut config);
    }
    let store = FakeStore::new(TLS_HOST, "user.gh", FAKE_BEARER, Some(TLS_HOST));
    let state = ProxyState::with_config(
        Arc::new(KeyState::new()),
        Arc::new(store),
        HashSet::new(),
        config,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let vm = listener.local_addr().unwrap();
    tokio::spawn(serve_vm(listener, Arc::new(state)));
    let (s, head) = guest_connect(vm, VM_V2, TLS_HOST).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let mut tls = guest_tls(s, &proxy_root, TLS_HOST).await.unwrap();
    let req = format!("GET / HTTP/1.1\r\nHost: {TLS_HOST}\r\nConnection: close\r\n\r\n");
    let text = exchange(&mut tls, &req).await;
    text.lines().next().unwrap_or_default().to_owned()
}

#[tokio::test]
async fn extra_ca_makes_the_token_path_trust_a_private_ca_upstream() {
    let ok = http_response("200 OK", "", "ok");
    let (upstream, log, root) = tls_upstream(PRIVATE_TLS_HOST, ok).await;
    let untrusting = tls_harness(upstream, log.clone(), None).await;
    assert_eq!(token_status(&untrusting).await, 502);
    let trusting = tls_harness(upstream, log, Some(&root)).await;
    assert_eq!(token_status(&trusting).await, 200);
}

#[tokio::test]
async fn extra_ca_makes_the_vm_plain_path_trust_a_private_ca_upstream() {
    let (upstream, log, root) = tls_upstream(TLS_HOST, http_response("200 OK", "", "ok")).await;
    let untrusting = tls_harness(upstream, log.clone(), None).await;
    assert_eq!(vm_plain_status(&untrusting).await, 502);
    let trusting = tls_harness(upstream, log, Some(&root)).await;
    assert_eq!(vm_plain_status(&trusting).await, 200);
}

#[tokio::test]
async fn extra_ca_makes_the_vm_intercept_path_trust_a_private_ca_upstream() {
    assert!(intercept_status(false).await.contains(" 502"));
    assert!(intercept_status(true).await.starts_with("HTTP/1.1 200"));
}

#[test]
fn extra_ca_setting_is_off_by_default_and_blank_is_off() {
    let none: Vec<CertificateDer<'static>> = Vec::new();
    assert_eq!(
        ProxyConfig::from_vars(&|_| None).unwrap().extra_ca_roots,
        none
    );
    let blank = |k: &str| (k == EXTRA_CA_ENV).then(|| "  ".to_owned());
    assert_eq!(ProxyConfig::from_vars(&blank).unwrap().extra_ca_roots, none);
}

#[test]
fn extra_ca_accepts_a_bundle_of_certificates() {
    let (_, a) = test_vm_ca();
    let (_, b) = test_vm_ca();
    let roots = config_with_extra_ca(Some(&format!("{a}\n{b}"))).unwrap();
    assert_eq!(roots.extra_ca_roots.len(), 2);
}

#[test]
fn extra_ca_roots_are_trusted_on_top_of_the_bundled_web_roots() {
    let web = service_kit::http_client::web_roots().len();
    let plain = ProxyConfig::default();
    assert_eq!(plain.upstream_roots(false).unwrap().len(), web);
    let (_, root) = test_vm_ca();
    let mut config = ProxyConfig::default();
    trusting(&root)(&mut config);
    assert_eq!(config.upstream_roots(false).unwrap().len(), web + 1);
}

#[test]
fn extra_ca_refuses_a_key_block_a_certless_file_and_a_missing_file() {
    let (_, key) = service_kit::test_certs::self_signed_pems();
    let (_, cert) = test_vm_ca();
    let with_key = format!("{cert}\n{key}");
    let cases = [
        (
            "key",
            Some(with_key.as_str()),
            "non-certificate PEM block (PRIVATE KEY)",
        ),
        ("empty", Some("not a pem\n"), "holds no certificate"),
        ("missing", None, "cannot read"),
    ];
    for (tag, contents, expect) in cases {
        let err = config_with_extra_ca(contents).err().expect(tag);
        assert!(
            err.starts_with(EXTRA_CA_ENV) && err.contains(expect),
            "{err}"
        );
        assert!(
            !err.contains(key.lines().nth(1).unwrap()),
            "key body leaked"
        );
    }
}
