//! Unit tests for mint/verify.

use crate::*;

const NOW: u64 = 1_000_000;
const KID: &str = "k1";

fn claims() -> Claims {
    Claims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_EGRESS_PROXY.into(),
        sub: "agent".into(),
        uid: "user".into(),
        tid: "task".into(),
        ah: body_hash(b"action"),
        bh: None,
        dst: Destination {
            scheme: "https".into(),
            host: "example.com".into(),
            port: 443,
            method: "GET".into(),
            path_prefix: "/".into(),
        },
        cred: "cred".into(),
        iat: NOW,
        exp: NOW + 30,
        n: 1,
        rd: None,
    }
}

fn setup() -> (SigningKey, KeySet) {
    let sk = SigningKey::generate(KID);
    let mut ks = KeySet::new();
    assert!(ks.insert(KID, &sk.public_key_bytes(), 0, u64::MAX));
    (sk, ks)
}

/// Body hashes are compared across services (and the TypeScript side): lowercase hex SHA-256.
#[test]
fn body_hash_is_lowercase_hex_sha256() {
    assert_eq!(
        body_hash(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        body_hash(b"action"),
        "bd938c688f49b77c7fc537c6b9222e2c97ebddd63076b87f2feaec66fb9c05d0"
    );
}

#[test]
fn roundtrip() {
    let (sk, ks) = setup();
    let t = mint(&sk, &claims()).unwrap();
    assert_eq!(verify(&t, &ks, NOW).unwrap(), claims());
}

#[test]
fn rd_claim_round_trips_when_present() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.rd = Some(2);
    let t = mint(&sk, &c).unwrap();
    assert_eq!(verify(&t, &ks, NOW).unwrap().rd, Some(2));
}

#[test]
fn rd_claim_is_omitted_when_absent() {
    let (sk, ks) = setup();
    let json = serde_json::to_value(claims()).unwrap();
    assert!(json.get("rd").is_none(), "absent rd must not be serialised");
    let t = mint(&sk, &claims()).unwrap();
    assert_eq!(verify(&t, &ks, NOW).unwrap().rd, None);
}

#[test]
fn legacy_payload_without_rd_deserialises() {
    let mut json = serde_json::to_value(claims()).unwrap();
    json.as_object_mut().unwrap().remove("rd");
    let c: Claims = serde_json::from_value(json).unwrap();
    assert_eq!(c.rd, None);
}

#[test]
fn tampered_is_invalid() {
    let (sk, ks) = setup();
    let mut t = mint(&sk, &claims()).unwrap();
    t.insert(12, 'A');
    assert_eq!(
        verify(&t, &ks, NOW).unwrap_err().reason_code(),
        "token_invalid"
    );
}

#[test]
fn unknown_kid_is_invalid() {
    let (sk, _) = setup();
    let t = mint(&sk, &claims()).unwrap();
    assert_eq!(verify(&t, &KeySet::new(), NOW), Err(TokenError::Invalid));
}

#[test]
fn wrong_aud_is_invalid() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.aud = "other".into();
    let t = mint(&sk, &c).unwrap();
    assert_eq!(verify(&t, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn expiry_and_skew() {
    let (sk, ks) = setup();
    let t = mint(&sk, &claims()).unwrap();
    let exp = claims().exp;
    assert!(verify(&t, &ks, exp + CLOCK_SKEW_SECS).is_ok());
    let err = verify(&t, &ks, exp + CLOCK_SKEW_SECS + 1).unwrap_err();
    assert_eq!(err.reason_code(), "token_expired");
}

#[test]
fn mint_refuses_long_ttl() {
    let (sk, _) = setup();
    let mut c = claims();
    c.exp = c.iat + MAX_TOKEN_TTL_SECS + 1;
    assert_eq!(mint(&sk, &c), Err(MintError::TtlTooLong));
}

#[test]
fn future_iat_beyond_skew_is_invalid() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.iat = NOW + CLOCK_SKEW_SECS + 1;
    c.exp = c.iat + 30;
    let t = mint(&sk, &c).unwrap();
    assert_eq!(verify(&t, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn iat_within_skew_is_accepted() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.iat = NOW + CLOCK_SKEW_SECS;
    c.exp = c.iat + 30;
    let t = mint(&sk, &c).unwrap();
    assert!(verify(&t, &ks, NOW).is_ok());
}

#[test]
fn overlong_lifetime_is_invalid() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.exp = c.iat + MAX_TOKEN_TTL_SECS + 1;
    let payload = serde_json::to_vec(&c).unwrap();
    let footer = serde_json::json!({ "kid": KID }).to_string();
    let t = pasetors::version4::PublicToken::sign(
        &sk.ed25519.secret,
        &payload,
        Some(footer.as_bytes()),
        None,
    )
    .unwrap();
    assert_eq!(verify(&t, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn key_outside_window_is_invalid() {
    let sk = SigningKey::generate(KID);
    let mut ks = KeySet::new();
    assert!(ks.insert(KID, &sk.public_key_bytes(), NOW + 100, NOW + 200));
    let t = mint(&sk, &claims()).unwrap();
    assert_eq!(verify(&t, &ks, NOW), Err(TokenError::Invalid));
}
