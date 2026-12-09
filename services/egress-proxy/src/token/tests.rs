//! Table-driven tests for token verification and the replay cache.

use std::sync::Arc;

use exec_token::{body_hash, mint, Claims, Destination, KeySet, SigningKey};
use http::{HeaderMap, HeaderValue, Method, Uri};

use super::{verify_request, Reason as R, ReplayCache, TOKEN_HEADER};

const NOW: u64 = 1_000;

type Case<'a> = (&'a str, &'a str, &'a [u8], u64, Option<R>);

fn keys(sk: &SigningKey) -> KeySet {
    let mut k = KeySet::new();
    assert!(k.insert(&sk.kid, &sk.public_key_bytes(), 0, 10_000));
    k
}

fn claims(method: &str, n: u32) -> Claims {
    Claims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: "egress-proxy".into(),
        sub: "a".into(),
        uid: "u".into(),
        tid: "t".into(),
        ah: "h".into(),
        bh: (method != "GET").then(|| body_hash(b"body")),
        dst: Destination {
            scheme: "https".into(),
            host: "a.io".into(),
            port: 443,
            method: method.into(),
            path_prefix: "/v1".into(),
        },
        cred: String::new(),
        iat: NOW,
        exp: NOW + 30,
        n,
        rd: None,
    }
}

fn headers(sk: &SigningKey, c: &Claims) -> HeaderMap {
    let mut h = HeaderMap::new();
    let token = mint(sk, c).unwrap();
    h.insert(TOKEN_HEADER, HeaderValue::from_str(&token).unwrap());
    h
}

fn run(c: &Claims, m: &str, uri: &str, body: &[u8], now: u64) -> Result<Claims, R> {
    let sk = SigningKey::generate("k");
    let h = headers(&sk, c);
    let uri: Uri = uri.parse().unwrap();
    let method = Method::from_bytes(m.as_bytes()).unwrap();
    let cache = ReplayCache::default();
    verify_request(&h, &method, &uri, body, &keys(&sk), &cache, now)
}

#[test]
fn reasons_table() {
    const DM: Option<R> = Some(R::DestinationMismatch);
    const TE: Option<R> = Some(R::TokenExpired);
    const BM: Option<R> = Some(R::BodyMismatch);
    let cases: Vec<Case<'_>> = vec![
        ("GET", "https://A.io/v1/x", b"", NOW, None),
        ("GET", "https://a.io:443/v1", b"", NOW, None),
        ("GET", "https://a.io/v1/x", b"", NOW + 100, TE),
        ("GET", "http://a.io:443/v1", b"", NOW, DM),
        ("GET", "https://evil.io/v1", b"", NOW, DM),
        ("GET", "https://a.io:8443/v1", b"", NOW, DM),
        ("HEAD", "https://a.io/v1", b"", NOW, DM),
        ("GET", "https://a.io/v10", b"", NOW, DM),
        ("GET", "https://a.io/v1/../x", b"", NOW, DM),
        ("GET", "https://a.io/v1/%2e%2E/x", b"", NOW, DM),
        ("POST", "https://a.io/v1", b"body", NOW, None),
        ("POST", "https://a.io/v1", b"other", NOW, BM),
    ];
    for (m, uri, body, now, want) in cases {
        let c = claims(if m == "POST" { "POST" } else { "GET" }, 1);
        let got = run(&c, m, uri, body, now).err();
        assert_eq!(got, want, "{m} {uri}");
    }
    let mut nobh = claims("POST", 1);
    nobh.bh = None;
    let r = run(&nobh, "POST", "https://a.io/v1", b"", NOW);
    assert_eq!(r.unwrap_err(), R::BodyMismatch);
}

#[test]
fn missing_and_invalid_token() {
    let sk = SigningKey::generate("k");
    let uri: Uri = "https://a.io/v1".parse().unwrap();
    let cache = ReplayCache::default();
    let ks = keys(&sk);
    let r = verify_request(&HeaderMap::new(), &Method::GET, &uri, b"", &ks, &cache, NOW);
    assert_eq!(r.unwrap_err(), R::TokenMissing);
    let mut h = HeaderMap::new();
    h.insert(TOKEN_HEADER, HeaderValue::from_static("garbage"));
    let r = verify_request(&h, &Method::GET, &uri, b"", &ks, &cache, NOW);
    assert_eq!(r.unwrap_err(), R::TokenInvalid);
    let mut bad = HeaderMap::new();
    bad.insert(TOKEN_HEADER, HeaderValue::from_bytes(b"tok\xff").unwrap());
    let r = verify_request(&bad, &Method::GET, &uri, b"", &ks, &cache, NOW);
    assert_eq!(r.unwrap_err(), R::TokenInvalid);
    let h = headers(&sk, &claims("GET", 1));
    let empty = KeySet::new();
    let r = verify_request(&h, &Method::GET, &uri, b"", &empty, &cache, NOW);
    assert_eq!(r.unwrap_err(), R::TokenInvalid);
}

#[test]
fn exactly_n_uses_and_failed_checks_do_not_consume() {
    let sk = SigningKey::generate("k");
    let ks = keys(&sk);
    let h = headers(&sk, &claims("GET", 2));
    let cache = ReplayCache::default();
    let ok: Uri = "https://a.io/v1".parse().unwrap();
    let bad: Uri = "https://evil.io/v1".parse().unwrap();
    let go = |u: &Uri| verify_request(&h, &Method::GET, u, b"", &ks, &cache, NOW);
    assert_eq!(go(&bad).unwrap_err(), R::DestinationMismatch);
    assert!(go(&ok).is_ok());
    assert!(go(&ok).is_ok());
    assert_eq!(go(&ok).unwrap_err(), R::TokenReplayed);
}

#[test]
fn concurrent_single_use_has_one_winner() {
    let cache = Arc::new(ReplayCache::default());
    let handles: Vec<_> = (0..16)
        .map(|_| {
            let c = cache.clone();
            std::thread::spawn(move || c.try_use("j", 1, NOW + 30, NOW))
        })
        .collect();
    let wins = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .filter(|w| *w)
        .count();
    assert_eq!(wins, 1);
}

#[test]
fn eviction_and_bound() {
    let cache = ReplayCache::new(2);
    assert!(cache.try_use("a", 1, 100, 50));
    assert!(cache.try_use("b", 1, 100, 50));
    assert!(!cache.try_use("c", 1, 100, 50), "full fails closed");
    assert_eq!(cache.len(), 2);
    assert!(cache.try_use("c", 1, 300, 200), "expired entries evicted");
    assert_eq!(cache.len(), 1);
}

#[test]
fn reason_serializes_to_contract_codes() {
    let s = serde_json::to_string(&R::CredentialNotOwned).unwrap();
    assert_eq!(s, "\"credential_not_owned\"");
    assert_eq!(R::DestinationMismatch.as_str(), "destination_mismatch");
    let s = serde_json::to_string(&R::CredentialNotAttached).unwrap();
    assert_eq!(s, "\"secret_not_attached_to_you\"");
    assert_eq!(
        R::CredentialNotAttached.as_str(),
        "secret_not_attached_to_you"
    );
    let s = serde_json::to_string(&R::CredentialPrefixMismatch).unwrap();
    assert_eq!(s, "\"secret_prefix_mismatch\"");
    assert_eq!(
        R::CredentialPrefixMismatch.as_str(),
        "secret_prefix_mismatch"
    );
}
