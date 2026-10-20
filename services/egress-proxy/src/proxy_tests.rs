//! End-to-end proxy tests with a local upstream and in-memory credentials.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use exec_token::{body_hash, mint, Claims, Destination, KeySet, SigningKey};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::credentials::{CredError, Credential, CredentialStore};
use crate::keys::KeyState;
use crate::proxy::{serve, ProxyConfig, ProxyState};
use crate::test_util::{fake_server, http_response, raw, silent_server, Log, MapLookup};

const SECRET: &str = "Bearer sekret";

/// Credential lookups seen by the store: `(uid, handle)`.
type Calls = Arc<Mutex<Vec<(String, String)>>>;

struct MemStore(HashMap<(String, String), String>, Calls);

#[tonic::async_trait]
impl CredentialStore for MemStore {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        let key = (uid.to_string(), handle.to_string());
        self.1.lock().unwrap().push(key.clone());
        let value = self.0.get(&key).ok_or(CredError::NotOwned)?;
        Ok(Credential {
            header: "Authorization".into(),
            value: value.clone(),
        })
    }
}

struct Harness {
    proxy: SocketAddr,
    upstream: SocketAddr,
    log: Log,
    calls: Calls,
    sk: SigningKey,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Config for tests: the local upstream is explicitly allowlisted as private
/// (as `EGRESS_PRIVATE_HOST_ALLOWLIST=127.0.0.1:<port>` would be), and DNS
/// is a fake that knows no names.
fn test_config(upstream: SocketAddr) -> ProxyConfig {
    ProxyConfig {
        private_allowlist: [
            format!("127.0.0.1:{}", upstream.port()),
            format!("internal.test:{}", upstream.port()),
        ]
        .into(),
        lookup: MapLookup::of(&[]),
        ..ProxyConfig::default()
    }
}

fn default_reply(_: &str) -> String {
    let hdr =
        format!("X-Leak: {SECRET}\r\nX-Ok: yes\r\nX-Resp-Hop: z\r\nConnection: x-resp-hop\r\n");
    http_response("200 OK", &hdr, "ok")
}

async fn start(with_keys: bool) -> Harness {
    start_cfg(with_keys, |_| {}).await
}

async fn start_cfg(with_keys: bool, tweak: impl FnOnce(&mut ProxyConfig)) -> Harness {
    start_with(default_reply, with_keys, tweak).await
}

async fn start_with<F>(reply: F, with_keys: bool, tweak: impl FnOnce(&mut ProxyConfig)) -> Harness
where
    F: Fn(&str) -> String + Send + Sync + 'static,
{
    let (upstream, log) = fake_server(reply).await;
    launch(upstream, log, with_keys, tweak).await
}

async fn launch(
    upstream: SocketAddr,
    log: Log,
    with_keys: bool,
    tweak: impl FnOnce(&mut ProxyConfig),
) -> Harness {
    let sk = SigningKey::generate("k1");
    let keys = Arc::new(KeyState::new());
    if with_keys {
        let mut set = KeySet::new();
        set.insert("k1", &sk.public_key_bytes(), 0, now() + 3600);
        keys.replace(set);
    }
    let owner = ("u1".to_string(), "h".to_string());
    let creds = HashMap::from([(owner, SECRET.to_string())]);
    let allow = ProxyState::parse_allowlist("127.0.0.1");
    let calls = Calls::default();
    let store = MemStore(creds, calls.clone());
    let mut config = test_config(upstream);
    tweak(&mut config);
    let state = ProxyState::with_config(keys, Arc::new(store), allow, config);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, Arc::new(state)));
    Harness {
        proxy,
        upstream,
        log,
        calls,
        sk,
    }
}

impl Harness {
    fn token(&self, jti: &str, uid: &str, n: u32) -> String {
        self.token_with(jti, uid, n, |_| {})
    }

    fn token_with(&self, jti: &str, uid: &str, n: u32, tweak: impl FnOnce(&mut Claims)) -> String {
        let mut claims = Claims {
            jti: jti.into(),
            iss: "policy-guard".into(),
            aud: "egress-proxy".into(),
            sub: "agent".into(),
            uid: uid.into(),
            tid: "t".into(),
            ah: "h".into(),
            bh: None,
            dst: Destination {
                scheme: "http".into(),
                host: "127.0.0.1".into(),
                port: self.upstream.port(),
                method: "GET".into(),
                path_prefix: "/v1".into(),
            },
            cred: "h".into(),
            iat: now(),
            exp: now() + 30,
            n,
            rd: None,
        };
        tweak(&mut claims);
        mint(&self.sk, &claims).unwrap()
    }

    /// Token-bearing GET of `path` on `host` (the Host/URL authority is `host:port`).
    fn get_at(&self, host: &str, path: &str, token: &str) -> String {
        let port = self.upstream.port();
        format!(
            "GET http://{host}:{port}{path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
             X-Execution-Token: {token}\r\n\r\n"
        )
    }

    fn get(&self, token: Option<&str>) -> String {
        let url = format!("http://127.0.0.1:{}/v1/x", self.upstream.port());
        let tok = token.map_or(String::new(), |t| format!("X-Execution-Token: {t}\r\n"));
        format!(
            "GET {url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
             Authorization: Bearer caller-auth\r\n{tok}\r\n"
        )
    }
}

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
    assert!(text.ends_with("01234"));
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

// ---- total deadline across redirects and body (#385) ----

/// Upstream that waits `delay` before answering: `/v1/a` → `/v1/b` → `/v1/c`
/// redirects, anything else is a 200. With `stall_body`, `/v1/c` promises a
/// body but sends only part of it and then goes quiet.
async fn slow_chain_server(delay: Duration, stall_body: bool) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let mut held = Vec::new();
        loop {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            tokio::time::sleep(delay).await;
            let line = req.lines().next().unwrap_or("");
            let to = |loc: &str| http_response("302 Found", &format!("Location: {loc}\r\n"), "");
            let reply = if line.contains("/v1/a ") {
                to("/v1/b")
            } else if line.contains("/v1/b ") {
                to("/v1/c")
            } else if stall_body {
                "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\npart".to_string()
            } else {
                http_response("200 OK", "", "end")
            };
            let _ = s.write_all(reply.as_bytes()).await;
            if stall_body {
                held.push(s);
            } else {
                let _ = s.shutdown().await;
            }
        }
    });
    addr
}

async fn slow_chain(delay_ms: u64, budget_ms: u64, stall_body: bool, id: &str) -> (u16, String) {
    let (status, text, _) = slow_chain_timed(delay_ms, budget_ms, stall_body, id).await;
    (status, text)
}

/// Like `slow_chain`, also returning the wall time the request took.
async fn slow_chain_timed(
    delay_ms: u64,
    budget_ms: u64,
    stall_body: bool,
    id: &str,
) -> (u16, String, Duration) {
    let upstream = slow_chain_server(Duration::from_millis(delay_ms), stall_body).await;
    let h = launch(upstream, Log::default(), true, |c| {
        c.upstream_timeout = Duration::from_millis(budget_ms);
    })
    .await;
    let tok = h.token_with(id, "u1", 1, with_rd(2));
    let started = std::time::Instant::now();
    let (status, text) = raw(h.proxy, &h.get_at("127.0.0.1", "/v1/a", &tok)).await;
    (status, text, started.elapsed())
}

#[tokio::test]
async fn slow_redirect_chain_exceeding_total_budget_times_out() {
    // Each hop (40 ms) is under the 100 ms budget; the three hops are not.
    let (status, text) = slow_chain(40, 100, false, "tot1").await;
    assert_eq!(status, 504, "{text}");
    assert!(text.contains(r#"{"reason":"upstream_timeout"}"#));
}

#[tokio::test]
async fn redirect_chain_within_total_budget_succeeds() {
    let (status, text) = slow_chain(0, 3000, false, "tot2").await;
    assert_eq!(status, 200, "{text}");
    assert!(text.ends_with("end"), "{text}");
}

#[tokio::test]
async fn body_stall_past_total_budget_aborts_the_transfer() {
    let (_, text) = slow_chain(0, 150, true, "tot3").await;
    assert!(text.contains("part"), "{text}");
    assert!(
        text.ends_with("part"),
        "stalled body was not relayed as complete: {text}"
    );
}

#[tokio::test]
async fn body_deadline_counts_time_spent_on_earlier_hops() {
    // Three hops of 100 ms put the stalled 200 headers at ~300 ms. The total
    // budget (500 ms) runs from the request start, so the abort lands at
    // ~500 ms - not at ~300 + 500 = 800 ms.
    let (_, text, elapsed) = slow_chain_timed(100, 500, true, "tot4").await;
    assert!(text.contains("part"), "{text}");
    assert!(
        text.ends_with("part"),
        "stalled body was not relayed as complete: {text}"
    );
    assert!(
        elapsed < Duration::from_millis(700),
        "body deadline restarted after the redirect hops: {elapsed:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(450),
        "aborted before the total budget: {elapsed:?}"
    );
}

// ---- same-host redirects via rd (#329) ----

fn redirect_reply(req: &str) -> String {
    let line = req.lines().next().unwrap_or("");
    let to = |status: &str, loc: &str| http_response(status, &format!("Location: {loc}\r\n"), "");
    if line.contains("/v1/a ") {
        to("302 Found", "/v1/b")
    } else if line.contains("/v1/b ") {
        to("302 Found", "/v1/c")
    } else if line.contains("/v1/x-host ") {
        to("302 Found", "http://other.test/v1/x")
    } else if line.contains("/v1/p ") && line.starts_with("POST") {
        to("303 See Other", "/v1/q")
    } else if line.contains("/v1/r ") && line.starts_with("POST") {
        to("307 Temporary Redirect", "/v1/q")
    } else {
        http_response("200 OK", "", "end")
    }
}

fn with_rd(rd: u8) -> impl FnOnce(&mut Claims) {
    move |c| {
        c.rd = Some(rd);
        c.cred = String::new();
    }
}

#[tokio::test]
async fn same_host_redirects_are_followed_within_budget() {
    let h = start_with(redirect_reply, true, |_| {}).await;
    let tok = h.token_with("rd1", "u1", 1, with_rd(2));
    let (status, text) = raw(h.proxy, &h.get_at("127.0.0.1", "/v1/a", &tok)).await;
    assert_eq!(status, 200, "{text}");
    let final_url = format!(
        "x-magnet-final-url: http://127.0.0.1:{}/v1/c",
        h.upstream.port()
    );
    assert!(text.to_ascii_lowercase().contains(&final_url), "{text}");
    assert_eq!(h.log.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn redirect_beyond_budget_is_returned_unchanged() {
    let h = start_with(redirect_reply, true, |_| {}).await;
    let tok = h.token_with("rd2", "u1", 1, with_rd(1));
    let (status, text) = raw(h.proxy, &h.get_at("127.0.0.1", "/v1/a", &tok)).await;
    assert_eq!(status, 302, "{text}");
    assert!(text.to_ascii_lowercase().contains("location: /v1/c"));
    assert_eq!(h.log.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn no_budget_means_no_redirect_following() {
    let h = start_with(redirect_reply, true, |_| {}).await;
    let (status, text) = raw(
        h.proxy,
        &h.get_at("127.0.0.1", "/v1/a", &h.token("rd3", "u1", 1)),
    )
    .await;
    assert_eq!(status, 302, "{text}");
    assert!(!text.to_ascii_lowercase().contains("x-magnet-final-url"));
    assert_eq!(h.log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn cross_host_redirect_is_returned_unchanged() {
    let h = start_with(redirect_reply, true, |_| {}).await;
    let tok = h.token_with("rd4", "u1", 1, with_rd(3));
    let (status, text) = raw(h.proxy, &h.get_at("127.0.0.1", "/v1/x-host", &tok)).await;
    assert_eq!(status, 302, "{text}");
    assert!(text
        .to_ascii_lowercase()
        .contains("location: http://other.test/v1/x"));
    assert_eq!(h.log.lock().unwrap().len(), 1);
}

/// A redirect aimed at a private address (literal, metadata IP, or a name that resolves to one)
/// is not the same host, so it is returned to the caller and never contacted by the proxy.
#[tokio::test]
async fn redirect_to_private_address_is_never_followed() {
    let lookup = MapLookup::of(&[("rebind.test", "127.0.0.1")]);
    let targets = [
        "http://169.254.169.254/latest/meta-data",
        "http://[::1]/v1/x",
        "http://rebind.test/v1/x",
    ];
    for (i, target) in targets.iter().enumerate() {
        let location = (*target).to_string();
        let reply =
            move |_: &str| http_response("302 Found", &format!("Location: {location}\r\n"), "");
        let lookup = lookup.clone();
        let h = start_with(reply, true, |c| c.lookup = lookup).await;
        let tok = h.token_with(&format!("rp{i}"), "u1", 1, with_rd(3));
        let (status, text) = raw(h.proxy, &h.get_at("127.0.0.1", "/v1/a", &tok)).await;
        assert_eq!(status, 302, "{target}: {text}");
        assert!(
            text.to_ascii_lowercase().contains("location: http"),
            "{text}"
        );
        assert_eq!(h.log.lock().unwrap().len(), 1, "{target} was followed");
    }
}

/// A redirect that stays on the host but moves to a port the allowlist does not cover is not
/// followed either, so an allowlisted private origin cannot be used to reach its other ports.
#[tokio::test]
async fn same_host_redirect_to_unlisted_port_is_not_followed() {
    let reply = |_: &str| http_response("302 Found", "Location: http://127.0.0.1:1/v1/x\r\n", "");
    let h = start_with(reply, true, |_| {}).await;
    let tok = h.token_with("rp9", "u1", 1, with_rd(3));
    let (status, _) = raw(h.proxy, &h.get_at("127.0.0.1", "/v1/a", &tok)).await;
    assert_eq!(status, 302);
    assert_eq!(h.log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn response_headers_echoing_the_injected_secret_are_dropped() {
    let reply = |_: &str| {
        let hdrs = format!(
            "X-Echo: prefix-{SECRET}-suffix\r\nSet-Cookie: s={SECRET}\r\n\
             X-Whole: {SECRET}\r\nX-Safe: yes\r\n"
        );
        http_response("200 OK", &hdrs, "ok")
    };
    let h = start_with(reply, true, |_| {}).await;
    let (status, text) = raw(h.proxy, &h.get(Some(&h.token("lk1", "u1", 1)))).await;
    assert_eq!(status, 200, "{text}");
    let lower = text.to_ascii_lowercase();
    assert!(!lower.contains("sekret"), "secret leaked: {text}");
    for gone in ["x-echo", "set-cookie", "x-whole"] {
        assert!(!lower.contains(gone), "{gone} relayed: {text}");
    }
    assert!(lower.contains("x-safe: yes"));
}

fn post(h: &Harness, path: &str, token: &str) -> String {
    let port = h.upstream.port();
    format!(
        "POST http://127.0.0.1:{port}{path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
         Content-Length: 5\r\nContent-Type: text/plain\r\nCookie: sid=1\r\n\
         X-Execution-Token: {token}\r\n\r\nhello"
    )
}

fn post_token(h: &Harness, jti: &str, rd: u8) -> String {
    h.token_with(jti, "u1", 1, |c| {
        with_rd(rd)(c);
        c.dst.method = "POST".into();
        c.bh = Some(body_hash(b"hello"));
    })
}

#[tokio::test]
async fn see_other_rewrites_post_to_get_and_drops_cookie() {
    let h = start_with(redirect_reply, true, |_| {}).await;
    let (status, text) = raw(h.proxy, &post(&h, "/v1/p", &post_token(&h, "rd5", 1))).await;
    assert_eq!(status, 200, "{text}");
    let log = h.log.lock().unwrap();
    assert_eq!(log.len(), 2);
    let (first, second) = (log[0].to_ascii_lowercase(), log[1].to_ascii_lowercase());
    assert!(first.contains("cookie: sid=1") && first.contains("hello"));
    assert!(second.starts_with("get /v1/q"), "{second}");
    assert!(!second.contains("cookie") && !second.contains("hello"));
    assert!(!second.contains("content-type"));
}

#[tokio::test]
async fn temporary_redirect_keeps_method_and_body() {
    let h = start_with(redirect_reply, true, |_| {}).await;
    let (status, text) = raw(h.proxy, &post(&h, "/v1/r", &post_token(&h, "rd6", 1))).await;
    assert_eq!(status, 200, "{text}");
    let log = h.log.lock().unwrap();
    let second = log[1].to_ascii_lowercase();
    assert!(
        second.starts_with("post /v1/q") && second.contains("hello"),
        "{second}"
    );
    assert!(!second.contains("cookie"));
}

#[tokio::test]
async fn redirect_budget_with_credential_or_over_cap_is_invalid() {
    let h = start(true).await;
    let with_cred = h.token_with("rd7", "u1", 1, |c| c.rd = Some(1));
    let over = h.token_with("rd8", "u1", 1, |c| {
        c.rd = Some(4);
        c.cred = String::new();
    });
    for tok in [with_cred, over] {
        let (status, text) = raw(h.proxy, &h.get(Some(&tok))).await;
        assert_eq!(status, 403, "{text}");
        assert!(text.contains(r#"{"reason":"token_invalid"}"#));
    }
    assert!(h.log.lock().unwrap().is_empty());
    assert!(h.calls.lock().unwrap().is_empty());
}

#[test]
fn follow_policy_is_same_origin_or_default_port_upgrade() {
    use crate::forward::follow_allowed as ok;
    let u = |s: &str| reqwest::Url::parse(s).unwrap();
    assert!(ok(&u("http://a.io/x"), &u("http://A.io/y")));
    assert!(ok(&u("https://a.io:8443/x"), &u("https://a.io:8443/y")));
    assert!(ok(&u("http://a.io/x"), &u("https://a.io/y")));
    assert!(!ok(&u("http://a.io:8080/x"), &u("https://a.io/y")));
    assert!(!ok(&u("http://a.io/x"), &u("https://a.io:8443/y")));
    assert!(!ok(&u("https://a.io/x"), &u("http://a.io/y")));
    assert!(!ok(&u("http://a.io/x"), &u("http://a.io:81/y")));
    assert!(!ok(&u("http://a.io/x"), &u("http://b.io/y")));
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
