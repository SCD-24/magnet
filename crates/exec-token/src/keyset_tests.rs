//! Unit tests for root-signed key sets.

use pasetors::version4::PublicToken;

use crate::*;

const NOW: u64 = 1_000_000;

fn root() -> SigningKey {
    SigningKey::generate(KEY_SET_ROOT_KID)
}

fn published(sk: &SigningKey, nbf: u64, naf: u64) -> PublishedKey {
    PublishedKey {
        kid: sk.kid.clone(),
        ed25519: hex::encode(sk.public_key_bytes()),
        nbf,
        naf,
    }
}

fn claims(keys: Vec<PublishedKey>) -> KeySetClaims {
    KeySetClaims {
        iss: "policy-guard".into(),
        aud: AUDIENCE_KEY_SET.into(),
        iat: NOW,
        exp: NOW + MAX_KEY_SET_TTL_SECS,
        keys,
    }
}

fn hand_signed(sk: &SigningKey, payload: &[u8]) -> String {
    let footer = serde_json::json!({ "kid": sk.kid }).to_string();
    PublicToken::sign(&sk.ed25519.secret, payload, Some(footer.as_bytes()), None).unwrap()
}

fn sign_claims(sk: &SigningKey, claims: &KeySetClaims) -> String {
    hand_signed(sk, &serde_json::to_vec(claims).unwrap())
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
        exp: NOW + 120,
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

fn verify_err(token: &str, rk: &SigningKey, now: u64) -> TokenError {
    verify_key_set(token, &rk.public_key_bytes(), now)
        .err()
        .expect("key set must be refused")
}

#[test]
fn roundtrip_returns_claims_and_a_working_key_set() {
    let rk = root();
    let guard = SigningKey::generate("guard-1");
    let other = SigningKey::generate("guard-2");
    let c = claims(vec![
        published(&guard, 0, u64::MAX),
        published(&other, 10, 20),
    ]);
    let token = mint_key_set(&rk, &c).unwrap();
    let (got, keys) = verify_key_set(&token, &rk.public_key_bytes(), NOW).unwrap();
    assert_eq!(got, c);
    let action = mint_action(&guard, &action_claims()).unwrap();
    assert_eq!(
        verify_action(&action, &keys, NOW, 0).unwrap(),
        action_claims()
    );
    let late = mint_action(&other, &action_claims()).unwrap();
    assert_eq!(
        verify_action(&late, &keys, NOW, 0),
        Err(TokenError::Invalid)
    );
}

#[test]
fn empty_key_list_roundtrips() {
    let rk = root();
    let c = claims(Vec::new());
    let token = mint_key_set(&rk, &c).unwrap();
    let (got, keys) = verify_key_set(&token, &rk.public_key_bytes(), NOW).unwrap();
    assert_eq!(got, c);
    assert!(keys.is_empty());
}

#[test]
fn set_signed_by_another_root_is_refused() {
    let rk = root();
    let impostor = root();
    let token = mint_key_set(&impostor, &claims(Vec::new())).unwrap();
    assert_eq!(verify_err(&token, &rk, NOW), TokenError::Invalid);
}

#[test]
fn action_and_egress_tokens_are_refused_as_key_sets() {
    let rk = root();
    let guard = SigningKey::generate("guard-1");
    for sk in [&rk, &guard] {
        let action = mint_action(sk, &action_claims()).unwrap();
        assert_eq!(verify_err(&action, &rk, NOW), TokenError::Invalid);
        let egress = mint(sk, &egress_claims()).unwrap();
        assert_eq!(verify_err(&egress, &rk, NOW), TokenError::Invalid);
    }
}

#[test]
fn tampered_payload_is_refused() {
    let rk = root();
    let token = mint_key_set(&rk, &claims(Vec::new())).unwrap();
    let mut parts: Vec<String> = token.split('.').map(str::to_string).collect();
    let body = &mut parts[2];
    let mid = body.len() / 2;
    let flipped = if &body[mid..=mid] == "A" { "B" } else { "A" };
    body.replace_range(mid..=mid, flipped);
    assert_eq!(verify_err(&parts.join("."), &rk, NOW), TokenError::Invalid);
}

#[test]
fn wrong_audience_is_refused() {
    let rk = root();
    let mut c = claims(Vec::new());
    c.aud = AUDIENCE_AGENT_COMPUTER.into();
    assert_eq!(mint_key_set(&rk, &c), Err(MintError::Sign));
    assert_eq!(
        verify_err(&sign_claims(&rk, &c), &rk, NOW),
        TokenError::Invalid
    );
}

#[test]
fn mint_with_another_kid_is_refused() {
    let not_root = SigningKey::generate("guard-1");
    assert_eq!(
        mint_key_set(&not_root, &claims(Vec::new())),
        Err(MintError::Sign)
    );
}

#[test]
fn lifetime_over_max_is_refused() {
    let rk = root();
    let mut c = claims(Vec::new());
    c.exp = c.iat + MAX_KEY_SET_TTL_SECS + 1;
    assert_eq!(mint_key_set(&rk, &c), Err(MintError::TtlTooLong));
    assert_eq!(
        verify_err(&sign_claims(&rk, &c), &rk, NOW),
        TokenError::Invalid
    );
}

#[test]
fn exp_before_iat_is_refused() {
    let rk = root();
    let mut c = claims(Vec::new());
    c.exp = c.iat - 1;
    assert_eq!(mint_key_set(&rk, &c), Err(MintError::TtlTooLong));
    assert_eq!(
        verify_err(&sign_claims(&rk, &c), &rk, NOW),
        TokenError::Invalid
    );
}

#[test]
fn expiry_allows_clock_skew_then_refuses() {
    let rk = root();
    let c = claims(Vec::new());
    let token = mint_key_set(&rk, &c).unwrap();
    let edge = c.exp + CLOCK_SKEW_SECS;
    assert!(verify_key_set(&token, &rk.public_key_bytes(), edge).is_ok());
    assert_eq!(verify_err(&token, &rk, edge + 1), TokenError::Expired);
}

#[test]
fn issued_in_the_future_is_accepted() {
    let rk = root();
    let mut c = claims(Vec::new());
    c.iat = NOW + 1000;
    c.exp = c.iat + 60;
    let token = mint_key_set(&rk, &c).unwrap();
    let (got, _) = verify_key_set(&token, &rk.public_key_bytes(), NOW).unwrap();
    assert_eq!(got, c);
}

#[test]
fn malformed_payload_is_refused() {
    let rk = root();
    let token = hand_signed(&rk, br#"{"iss":"policy-guard","aud":"vm-daemon-keys"}"#);
    assert_eq!(verify_err(&token, &rk, NOW), TokenError::Invalid);
}

#[test]
fn any_bad_key_refuses_the_whole_set() {
    let rk = root();
    let good = published(&SigningKey::generate("guard-1"), 0, u64::MAX);
    let other = SigningKey::generate("guard-2");
    let mut duplicate = published(&other, 0, u64::MAX);
    duplicate.kid = good.kid.clone();
    let mut empty_kid = published(&other, 0, u64::MAX);
    empty_kid.kid = String::new();
    let mut non_hex = published(&other, 0, u64::MAX);
    non_hex.ed25519 = "zz".repeat(32);
    let mut short = published(&other, 0, u64::MAX);
    short.ed25519 = hex::encode(&other.public_key_bytes()[..31]);
    for bad in [duplicate, empty_kid, non_hex, short] {
        let token = sign_claims(&rk, &claims(vec![good.clone(), bad]));
        assert_eq!(verify_err(&token, &rk, NOW), TokenError::Invalid);
    }
}
