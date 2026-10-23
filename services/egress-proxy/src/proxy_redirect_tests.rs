//! End-to-end proxy tests for redirects, total deadlines and secret-echo stripping.

use std::net::SocketAddr;
use std::time::Duration;

use exec_token::{body_hash, Claims};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::test_util::{
    http_response, launch, raw, start, start_with, Harness, Log, MapLookup, SECRET,
};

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
