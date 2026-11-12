//! Host comparisons treat a host and its single-trailing-dot form as one host:
//! the token destination match, the credential host pin and the tokenless
//! read-only allowlist. Nothing here touches the network (DNS is a fake that
//! knows no names).

use std::collections::HashSet;
use std::sync::Arc;

use bytes::Bytes;
use exec_token::{mint, Claims, Destination, KeySet, SigningKey};
use http::{HeaderMap, HeaderValue, Method, Request, StatusCode, Uri};
use http_body_util::BodyExt;
use token_verify::keys::KeyState;

use super::{pin_mismatch, tokenless, ProxyConfig, ProxyState};
use crate::credentials_tests::FakeStore;
use crate::test_util::MapLookup;
use crate::token::{verify_request, ReplayCache, TOKEN_HEADER};

/// Clock the test tokens are minted and checked at.
const NOW: u64 = 1_000;
/// Token lifetime in seconds.
const TTL: u64 = 30;
/// Key validity end, well past `NOW + TTL`.
const KEY_UNTIL: u64 = 10_000;
/// Destination port of every test token (the https default).
const HTTPS_PORT: u16 = 443;
/// Body of the refusal a tokenless request gets when its host is not listed.
const NOT_LISTED: &str = r#"{"reason":"token_missing"}"#;

/// A GET-only token for `https://<host>/v1`.
fn claims(host: &str) -> Claims {
    Claims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: "egress-proxy".into(),
        sub: "a".into(),
        uid: "u".into(),
        tid: "t".into(),
        ah: "h".into(),
        bh: None,
        dst: Destination {
            scheme: "https".into(),
            host: host.into(),
            port: HTTPS_PORT,
            method: "GET".into(),
            path_prefix: "/v1".into(),
        },
        cred: String::new(),
        iat: NOW,
        exp: NOW + TTL,
        n: 1,
        rd: None,
    }
}

/// True if a token minted for `dst_host` admits a GET of `uri`.
fn token_admits(dst_host: &str, uri: &str) -> bool {
    let sk = SigningKey::generate("k");
    let mut keys = KeySet::new();
    assert!(keys.insert(&sk.kid, &sk.public_key_bytes(), 0, KEY_UNTIL));
    let token = mint(&sk, &claims(dst_host)).unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(TOKEN_HEADER, HeaderValue::from_str(&token).unwrap());
    let uri: Uri = uri.parse().unwrap();
    let cache = ReplayCache::default();
    verify_request(&headers, &Method::GET, &uri, b"", &keys, &cache, NOW).is_ok()
}

#[test]
fn token_destination_ignores_one_trailing_dot_only() {
    let cases = [
        ("example.com", "https://example.com./v1", true),
        ("example.com.", "https://example.com/v1", true),
        ("example.com", "https://Example.COM/v1", true),
        ("example.com.", "https://example.com./v1", true),
        ("example.com", "https://evil.com./v1", false),
        ("example.com", "https://ample.com./v1", false),
        ("ample.com", "https://example.com/v1", false),
        ("example.com", "https://example.com../v1", false),
        ("example.com..", "https://example.com/v1", false),
        ("127.0.0.1", "https://127.0.0.1/v1", true),
        ("127.0.0.1", "https://127.0.0.2/v1", false),
        ("[::1]", "https://[::1]/v1", true),
        ("[::1]", "https://[::2]/v1", false),
    ];
    let wrong: Vec<_> = cases
        .iter()
        .filter(|(dst_host, uri, want)| token_admits(dst_host, uri) != *want)
        .collect();
    assert!(wrong.is_empty(), "wrong (dst, uri, want): {wrong:?}");
}

/// Proxy state with the given allowlist and credential pins, fake DNS and no
/// private destinations.
fn state(allowlist: &str, pins: &[(&str, &str)]) -> ProxyState {
    let config = ProxyConfig {
        lookup: MapLookup::of(&[]),
        cred_pins: pins
            .iter()
            .map(|(h, p)| ((*h).to_string(), (*p).to_string()))
            .collect(),
        ..ProxyConfig::default()
    };
    let store = FakeStore::new("unused.test", "h", "v", None);
    let allow: HashSet<String> = ProxyState::parse_allowlist(allowlist);
    ProxyState::with_config(Arc::new(KeyState::new()), Arc::new(store), allow, config)
}

#[tokio::test]
async fn credential_pin_ignores_one_trailing_dot_only() {
    let pins = [
        ("plain", "example.com"),
        ("dotted", "example.com."),
        ("ip", "127.0.0.1"),
        ("v6", "[::1]"),
    ];
    let s = state("", &pins);
    let cases = [
        ("plain", "example.com.", false),
        ("dotted", "example.com", false),
        ("plain", "Example.COM", false),
        ("dotted", "example.com.", false),
        ("plain", "evil.com.", true),
        ("plain", "ample.com", true),
        ("plain", "example.com..", true),
        ("ip", "127.0.0.1", false),
        ("ip", "127.0.0.2", true),
        ("v6", "[::1]", false),
        ("v6", "[::2]", true),
        ("unpinned", "anything.test", false),
    ];
    let wrong: Vec<_> = cases
        .iter()
        .filter(|(handle, host, want)| pin_mismatch(&s, handle, host) != *want)
        .collect();
    assert!(wrong.is_empty(), "wrong (handle, host, want): {wrong:?}");
}

/// True if a tokenless GET of `uri` got past the allowlist (any answer other
/// than the `token_missing` refusal).
async fn tokenless_listed(s: &ProxyState, uri: &str) -> bool {
    let req = Request::get(uri).body(()).unwrap();
    let (parts, ()) = req.into_parts();
    let resp = tokenless(s, parts, Bytes::new()).await;
    let status = resp.status();
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    !(status == StatusCode::FORBIDDEN && body == NOT_LISTED.as_bytes())
}

#[tokio::test]
async fn tokenless_allowlist_ignores_one_trailing_dot_only() {
    let s = state("example.com, dotted.test., 127.0.0.1, [::1]", &[]);
    let cases = [
        ("http://example.com./", true),
        ("http://dotted.test/", true),
        ("http://dotted.test./", true),
        ("http://example.com/", true),
        ("http://EXAMPLE.com/", true),
        ("http://evil.com./", false),
        ("http://ample.com./", false),
        ("http://example.com../", false),
        ("http://127.0.0.1/", true),
        ("http://127.0.0.2/", false),
        ("http://[::1]/", true),
        ("http://[::2]/", false),
    ];
    let mut wrong = Vec::new();
    for (uri, want) in cases {
        if tokenless_listed(&s, uri).await != want {
            wrong.push((uri, want));
        }
    }
    assert!(wrong.is_empty(), "wrong (uri, want): {wrong:?}");
}
