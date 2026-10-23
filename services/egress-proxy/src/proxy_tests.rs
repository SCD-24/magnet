//! End-to-end proxy tests with a local upstream and in-memory credentials.

use std::collections::HashMap;
use std::time::Duration;

use crate::proxy::ProxyConfig;
use crate::test_util::{
    http_response, launch, raw, silent_server, start, start_cfg, start_with, Log, MapLookup,
};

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
