//! Verifier tests with a locally generated key and an axum JWKS stub.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use rcgen::KeyPair;
use serde_json::{json, Value};

use super::*;

const ISS: &str = "https://idp.test";
const AUD: &str = "magnet";

struct Key {
    kid: String,
    pair: KeyPair,
}

impl Key {
    fn new(kid: &str) -> Self {
        Self {
            kid: kid.to_string(),
            pair: KeyPair::generate().unwrap(),
        }
    }

    fn jwk(&self) -> Value {
        let raw = self.pair.public_key_raw();
        json!({"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": self.kid,
            "x": URL_SAFE_NO_PAD.encode(&raw[1..33]), "y": URL_SAFE_NO_PAD.encode(&raw[33..65])})
    }

    fn sign(&self, claims: &Value) -> String {
        let mut h = Header::new(Algorithm::ES256);
        h.kid = Some(self.kid.clone());
        let key = EncodingKey::from_ec_pem(self.pair.serialize_pem().as_bytes()).unwrap();
        encode(&h, claims, &key).unwrap()
    }
}

fn now() -> i64 {
    i64::try_from(crate::token::unix_now()).unwrap()
}

fn claims(iss: &str, aud: &str, exp: i64) -> Value {
    json!({"iss": iss, "aud": aud, "sub": "user-1", "exp": exp, "acr": "stepup",
        "auth_time": now()})
}

struct Stub {
    body: Mutex<Value>,
    hits: AtomicUsize,
}

async fn serve(keys: &[&Key]) -> (Arc<Stub>, String) {
    let stub = Arc::new(Stub {
        body: Mutex::new(json!({"keys": keys.iter().map(|k| k.jwk()).collect::<Vec<_>>()})),
        hits: AtomicUsize::new(0),
    });
    let state = stub.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let url = format!("{base}/jwks");
    let discovery = json!({"issuer": base, "jwks_uri": url});
    let app = axum::Router::new()
        .route(
            "/jwks",
            axum::routing::get(move || {
                let s = state.clone();
                async move {
                    s.hits.fetch_add(1, Ordering::SeqCst);
                    axum::Json(s.body.lock().unwrap().clone())
                }
            }),
        )
        .route(
            "/.well-known/openid-configuration",
            axum::routing::get(move || {
                let d = discovery.clone();
                async move { axum::Json(d) }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (stub, url)
}

fn verifier(url: String) -> JwksVerifier {
    JwksVerifier::new(OidcConfig {
        issuer: ISS.into(),
        audience: AUD.into(),
        jwks_url: Some(url),
    })
    .unwrap()
}

#[tokio::test]
async fn jwks_is_discovered_from_the_issuer() {
    let key = Key::new("k1");
    let (_, url) = serve(&[&key]).await;
    let base = url.trim_end_matches("/jwks").to_string();
    let v = JwksVerifier::new(OidcConfig {
        issuer: base.clone(),
        audience: AUD.into(),
        jwks_url: None,
    })
    .unwrap();
    let id = v
        .verify(&key.sign(&claims(&base, AUD, now() + 600)))
        .await
        .unwrap();
    assert_eq!(id.subject, "user-1");
}

#[tokio::test]
async fn empty_or_missing_sub_is_invalid() {
    let key = Key::new("k1");
    let (_, url) = serve(&[&key]).await;
    let v = verifier(url);
    let mut empty = claims(ISS, AUD, now() + 600);
    empty["sub"] = json!("");
    let mut missing = claims(ISS, AUD, now() + 600);
    missing.as_object_mut().unwrap().remove("sub");
    for bad in [empty, missing] {
        assert_eq!(v.verify(&key.sign(&bad)).await, Err(OidcError::Invalid));
    }
}

#[tokio::test]
async fn valid_token_yields_identity() {
    let key = Key::new("k1");
    let (_, url) = serve(&[&key]).await;
    let id = verifier(url)
        .verify(&key.sign(&claims(ISS, AUD, now() + 600)))
        .await
        .unwrap();
    assert_eq!((id.issuer.as_str(), id.subject.as_str()), (ISS, "user-1"));
    assert_eq!(id.acr.as_deref(), Some("stepup"));
}

#[tokio::test]
async fn wrong_issuer_audience_and_expiry_are_invalid() {
    let key = Key::new("k1");
    let (_, url) = serve(&[&key]).await;
    let v = verifier(url);
    for bad in [
        claims("https://evil", AUD, now() + 600),
        claims(ISS, "other", now() + 600),
        claims(ISS, AUD, now() - 3600),
    ] {
        assert_eq!(v.verify(&key.sign(&bad)).await, Err(OidcError::Invalid));
    }
    assert_eq!(v.verify("not-a-jwt").await, Err(OidcError::Invalid));
}

#[tokio::test]
async fn unknown_kid_triggers_refetch() {
    let (k1, k2) = (Key::new("k1"), Key::new("k2"));
    let (stub, url) = serve(&[&k1]).await;
    let v = verifier(url);
    let good = claims(ISS, AUD, now() + 600);
    v.verify(&k1.sign(&good)).await.unwrap();
    v.verify(&k1.sign(&good)).await.unwrap();
    assert_eq!(stub.hits.load(Ordering::SeqCst), 1);
    *stub.body.lock().unwrap() = json!({"keys": [k2.jwk()]});
    v.verify(&k2.sign(&good)).await.unwrap();
    assert_eq!(stub.hits.load(Ordering::SeqCst), 2);
    let unknown = Key::new("k3");
    assert_eq!(
        v.verify(&unknown.sign(&good)).await,
        Err(OidcError::Invalid)
    );
    assert_eq!(stub.hits.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn unreachable_jwks_is_unavailable() {
    let key = Key::new("k1");
    let v = verifier("http://127.0.0.1:1/jwks".into());
    let token = key.sign(&claims(ISS, AUD, now() + 600));
    assert_eq!(v.verify(&token).await, Err(OidcError::Unavailable));
}

/// A P-384 key made by rcgen; its JWK carries the 48-byte coordinates.
fn p384_key(kid: &str) -> Key {
    Key {
        kid: kid.to_string(),
        pair: KeyPair::generate_for(&rcgen::PKCS_ECDSA_P384_SHA384).unwrap(),
    }
}

fn p384_jwk(key: &Key) -> Value {
    let raw = key.pair.public_key_raw();
    json!({"kty": "EC", "crv": "P-384", "alg": "ES384", "use": "sig", "kid": key.kid,
        "x": URL_SAFE_NO_PAD.encode(&raw[1..49]), "y": URL_SAFE_NO_PAD.encode(&raw[49..97])})
}

fn p384_sign(key: &Key, alg: Algorithm, claims: &Value) -> String {
    let mut h = Header::new(alg);
    h.kid = Some(key.kid.clone());
    let enc = EncodingKey::from_ec_pem(key.pair.serialize_pem().as_bytes()).unwrap();
    encode(&h, claims, &enc).unwrap()
}

#[test]
fn the_accepted_algorithms_are_exactly_the_four_asymmetric_ones() {
    assert_eq!(
        ACCEPTED_ALGS,
        [
            Algorithm::RS256,
            Algorithm::ES256,
            Algorithm::ES384,
            Algorithm::RS384
        ]
    );
}

#[tokio::test]
async fn an_es384_token_verifies_against_a_p384_jwk() {
    let key = p384_key("p384");
    let (stub, url) = serve(&[]).await;
    *stub.body.lock().unwrap() = json!({"keys": [p384_jwk(&key)]});
    let token = p384_sign(&key, Algorithm::ES384, &claims(ISS, AUD, now() + 600));
    let id = verifier(url).verify(&token).await.unwrap();
    assert_eq!((id.issuer.as_str(), id.subject.as_str()), (ISS, "user-1"));
}

#[tokio::test]
async fn an_es384_token_signed_by_another_key_is_invalid() {
    let (trusted, attacker) = (p384_key("p384"), p384_key("p384"));
    let (stub, url) = serve(&[]).await;
    *stub.body.lock().unwrap() = json!({"keys": [p384_jwk(&trusted)]});
    let forged = p384_sign(&attacker, Algorithm::ES384, &claims(ISS, AUD, now() + 600));
    assert_eq!(verifier(url).verify(&forged).await, Err(OidcError::Invalid));
}

#[tokio::test]
async fn an_es384_token_is_invalid_against_a_p256_key() {
    let p256 = Key::new("shared-kid");
    let p384 = p384_key("shared-kid");
    let (_, url) = serve(&[&p256]).await;
    let token = p384_sign(&p384, Algorithm::ES384, &claims(ISS, AUD, now() + 600));
    assert_eq!(verifier(url).verify(&token).await, Err(OidcError::Invalid));
}

#[tokio::test]
async fn an_rs384_token_verifies_and_a_wrong_signature_does_not() {
    let (stub, url) = serve(&[]).await;
    let mut jwk = rsa_jwk("r384", &rsa_key("rsa2048", "n"), E_65537);
    jwk["alg"] = json!("RS384");
    *stub.body.lock().unwrap() = json!({ "keys": [jwk] });
    let v = verifier(url);
    let good = claims(ISS, AUD, now() + 600);
    let mut h = Header::new(Algorithm::RS384);
    h.kid = Some("r384".into());
    let enc = EncodingKey::from_rsa_pem(rsa_key("rsa2048", "pem").as_bytes()).unwrap();
    let token = encode(&h, &good, &enc).unwrap();
    assert_eq!(v.verify(&token).await.unwrap().subject, "user-1");
    // The same token signed by another RSA key: that key is not the one in the JWKS.
    let other = EncodingKey::from_rsa_pem(rsa_key("rsa1024", "pem").as_bytes()).unwrap();
    let forged = encode(&h, &good, &other).unwrap();
    assert_eq!(v.verify(&forged).await, Err(OidcError::Invalid));
}

/// A token header and payload with an arbitrary `alg`, signature part `sig`.
fn raw_token(alg: &str, kid: &str, sig: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(json!({"alg": alg, "typ": "JWT", "kid": kid}).to_string());
    let payload = URL_SAFE_NO_PAD.encode(claims(ISS, AUD, now() + 600).to_string());
    format!("{header}.{payload}.{sig}")
}

#[tokio::test]
async fn hs256_none_and_unlisted_algorithms_are_still_refused() {
    let key = Key::new("k1");
    let (_, url) = serve(&[&key]).await;
    let v = verifier(url);
    // A real HS256 token, MACed with the public x coordinate as the secret (key confusion).
    let mut h = Header::new(Algorithm::HS256);
    h.kid = Some("k1".into());
    let secret = key.jwk()["x"].as_str().unwrap().to_string();
    let mac = EncodingKey::from_secret(secret.as_bytes()).unwrap();
    let hs256 = encode(&h, &claims(ISS, AUD, now() + 600), &mac).unwrap();
    assert_eq!(v.verify(&hs256).await, Err(OidcError::Invalid));
    for alg in [
        "none", "HS384", "HS512", "ES512", "PS256", "PS384", "RS512", "EdDSA",
    ] {
        for sig in ["", "AAAA"] {
            let token = raw_token(alg, "k1", sig);
            assert_eq!(
                v.verify(&token).await,
                Err(OidcError::Invalid),
                "{alg} {sig}"
            );
        }
    }
}

/// Fixed RSA keys made with `openssl genpkey -algorithm RSA`: each its PKCS#8 PEM and its
/// base64url modulus.
const RSA_KEYS: &str = include_str!("rsa_keys.json");
/// The base64url encodings of e = 65537, 2, 65536, 2^33 + 1 and 65537 with a leading zero byte.
const E_65537: &str = "AQAB";
const E_TWO: &str = "Ag";
const E_EVEN: &str = "AQAA";
const E_ABOVE_MAX: &str = "AgAAAAE";
const E_LEADING_ZERO: &str = "AAEAAQ";

fn rsa_key(name: &str, field: &str) -> String {
    let keys: Value = serde_json::from_str(RSA_KEYS).unwrap();
    keys[name][field].as_str().unwrap().to_string()
}

fn rsa_jwk(kid: &str, n: &str, e: &str) -> Value {
    json!({"kty": "RSA", "alg": "RS256", "use": "sig", "kid": kid, "n": n, "e": e})
}

fn rsa_sign(name: &str, kid: &str, claims: &Value) -> String {
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some(kid.to_string());
    let key = EncodingKey::from_rsa_pem(rsa_key(name, "pem").as_bytes()).unwrap();
    encode(&h, claims, &key).unwrap()
}

#[tokio::test]
async fn a_2048_bit_rsa_key_verifies_a_token() {
    let (stub, url) = serve(&[]).await;
    *stub.body.lock().unwrap() =
        json!({"keys": [rsa_jwk("r1", &rsa_key("rsa2048", "n"), E_65537)]});
    let token = rsa_sign("rsa2048", "r1", &claims(ISS, AUD, now() + 600));
    assert_eq!(
        verifier(url).verify(&token).await.unwrap().subject,
        "user-1"
    );
}

#[tokio::test]
async fn rsa_keys_ring_refused_are_dropped() {
    let n2048 = rsa_key("rsa2048", "n");
    let mut leading_zero = vec![0];
    leading_zero.extend(URL_SAFE_NO_PAD.decode(&n2048).unwrap());
    let leading_zero = URL_SAFE_NO_PAD.encode(leading_zero);
    let dropped = [
        rsa_jwk("1024-bit", &rsa_key("rsa1024", "n"), E_65537),
        rsa_jwk("n-leading-zero", &leading_zero, E_65537),
        rsa_jwk("e-two", &n2048, E_TWO),
        rsa_jwk("e-even", &n2048, E_EVEN),
        rsa_jwk("e-above-max", &n2048, E_ABOVE_MAX),
        rsa_jwk("e-leading-zero", &n2048, E_LEADING_ZERO),
    ];
    let (stub, url) = serve(&[]).await;
    let mut keys = dropped.to_vec();
    keys.push(rsa_jwk("kept", &n2048, E_65537));
    *stub.body.lock().unwrap() = json!({ "keys": keys });
    let v = verifier(url);
    v.refresh().await.unwrap();
    assert!(v.cached("kept").is_some());
    for jwk in &dropped {
        let kid = jwk["kid"].as_str().unwrap();
        assert!(v.cached(kid).is_none(), "{kid}");
    }
    let small = rsa_sign("rsa1024", "1024-bit", &claims(ISS, AUD, now() + 600));
    assert_eq!(v.verify(&small).await, Err(OidcError::Invalid));
}

/// An odd modulus of `len` bytes with a non-zero leading byte.
fn modulus_of(len: usize) -> Vec<u8> {
    let mut n = vec![0xff; len];
    n[0] = 0x80;
    n
}

#[test]
fn rsa_modulus_is_capped_at_4096_bits() {
    assert!(rsa_modulus_ok(&modulus_of(512)));
    assert!(!rsa_modulus_ok(&modulus_of(513)));
}

#[test]
fn step_up_requires_acr_and_fresh_auth_time() {
    let policy = StepUp {
        acr: "stepup".into(),
        max_age_secs: 300,
    };
    let id = |acr: Option<&str>, auth_time: Option<i64>| Identity {
        issuer: ISS.into(),
        subject: "u".into(),
        acr: acr.map(Into::into),
        auth_time,
    };
    assert!(step_up_satisfied(
        &id(Some("stepup"), Some(900)),
        &policy,
        1000
    ));
    assert!(step_up_satisfied(
        &id(Some("stepup"), Some(700)),
        &policy,
        1000
    ));
    assert!(!step_up_satisfied(&id(None, Some(900)), &policy, 1000));
    assert!(!step_up_satisfied(
        &id(Some("pwd"), Some(900)),
        &policy,
        1000
    ));
    assert!(!step_up_satisfied(
        &id(Some("stepup"), Some(699)),
        &policy,
        1000
    ));
    assert!(!step_up_satisfied(&id(Some("stepup"), None), &policy, 1000));
}
