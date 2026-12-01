//! Unit tests for control-token mint/verify.

use pasetors::version4::PublicToken;

use crate::*;

const NOW: u64 = 1_000_000;
const KID: &str = "k1";

fn claims() -> ControlClaims {
    ControlClaims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_DESKTOP_CONTROL.into(),
        sub: "agent".into(),
        uid: "user".into(),
        iat: NOW,
        exp: NOW + MAX_CONTROL_TOKEN_TTL_SECS,
    }
}

fn setup() -> (SigningKey, KeySet) {
    let sk = SigningKey::generate(KID);
    let mut ks = KeySet::new();
    assert!(ks.insert(&sk.kid, &sk.public_key_bytes(), 0, u64::MAX));
    (sk, ks)
}

fn hand_signed(sk: &SigningKey, payload: &serde_json::Value) -> String {
    let payload = serde_json::to_vec(payload).unwrap();
    let footer = serde_json::json!({ "kid": sk.kid }).to_string();
    PublicToken::sign(&sk.ed25519.secret, &payload, Some(footer.as_bytes()), None).unwrap()
}

fn action_claims() -> ActionClaims {
    ActionClaims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_AGENT_COMPUTER.into(),
        sub: "agent".into(),
        uid: "user".into(),
        tid: "task".into(),
        rid: "req".into(),
        did: "dec".into(),
        tool: "computer@1:click".into(),
        ah: body_hash(b"action"),
        iat: NOW,
        exp: NOW + 30,
        una: false,
    }
}

fn egress_claims() -> Claims {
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

#[test]
fn roundtrip() {
    let (sk, ks) = setup();
    let t = mint_control(&sk, &claims()).unwrap();
    assert_eq!(verify_control(&t, &ks, NOW).unwrap(), claims());
}

#[test]
fn action_and_egress_tokens_are_refused_as_control_tokens() {
    let (sk, ks) = setup();
    let at = mint_action(&sk, &action_claims()).unwrap();
    assert_eq!(verify_control(&at, &ks, NOW), Err(TokenError::Invalid));
    let et = mint(&sk, &egress_claims()).unwrap();
    assert_eq!(verify_control(&et, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn control_token_is_refused_as_action_and_egress_token() {
    let (sk, ks) = setup();
    let t = mint_control(&sk, &claims()).unwrap();
    assert_eq!(verify_action(&t, &ks, NOW, 0), Err(TokenError::Invalid));
    assert_eq!(verify(&t, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn wrong_audience_is_refused() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.aud = AUDIENCE_AGENT_COMPUTER.into();
    let t = mint_control(&sk, &c).unwrap();
    assert_eq!(verify_control(&t, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn unknown_claims_are_refused() {
    let (sk, ks) = setup();
    let mut v = serde_json::to_value(claims()).unwrap();
    v["vm"] = "vm1".into();
    assert_eq!(
        verify_control(&hand_signed(&sk, &v), &ks, NOW),
        Err(TokenError::Invalid)
    );
}

#[test]
fn ttl_over_max_is_refused_at_mint_and_verify() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.exp = c.iat + MAX_CONTROL_TOKEN_TTL_SECS + 1;
    assert_eq!(mint_control(&sk, &c), Err(MintError::TtlTooLong));
    let signed = hand_signed(&sk, &serde_json::to_value(&c).unwrap());
    assert_eq!(verify_control(&signed, &ks, NOW), Err(TokenError::Invalid));
    c.exp = c.iat - 1;
    assert_eq!(mint_control(&sk, &c), Err(MintError::TtlTooLong));
}

#[test]
fn expiry_allows_exactly_the_clock_skew() {
    let (sk, ks) = setup();
    let t = mint_control(&sk, &claims()).unwrap();
    let exp = claims().exp;
    assert!(verify_control(&t, &ks, exp + CLOCK_SKEW_SECS).is_ok());
    assert_eq!(
        verify_control(&t, &ks, exp + CLOCK_SKEW_SECS + 1),
        Err(TokenError::Expired)
    );
}

#[test]
fn future_iat_is_accepted() {
    let (sk, ks) = setup();
    let t = mint_control(&sk, &claims()).unwrap();
    assert_eq!(verify_control(&t, &ks, NOW - 3_600).unwrap(), claims());
}

#[test]
fn key_window_has_no_leeway() {
    let sk = SigningKey::generate(KID);
    let mut ks = KeySet::new();
    assert!(ks.insert(&sk.kid, &sk.public_key_bytes(), NOW, NOW + 10));
    let t = mint_control(&sk, &claims()).unwrap();
    assert!(verify_control(&t, &ks, NOW + 10).is_ok());
    assert_eq!(verify_control(&t, &ks, NOW + 11), Err(TokenError::Invalid));
    assert_eq!(verify_control(&t, &ks, NOW - 1), Err(TokenError::Invalid));
}

#[test]
fn unknown_kid_is_refused() {
    let (sk, _) = setup();
    let other = SigningKey::generate("other");
    let mut ks = KeySet::new();
    assert!(ks.insert(&other.kid, &other.public_key_bytes(), 0, u64::MAX));
    let t = mint_control(&sk, &claims()).unwrap();
    assert_eq!(verify_control(&t, &ks, NOW), Err(TokenError::Invalid));
}
