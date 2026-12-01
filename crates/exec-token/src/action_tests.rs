//! Unit tests for action-token mint/verify.

use pasetors::version4::PublicToken;

use crate::*;

const NOW: u64 = 1_000_000;
const KID: &str = "k1";

fn claims() -> ActionClaims {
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

fn keys_with(sk: &SigningKey, not_before: u64, not_after: u64) -> KeySet {
    let mut ks = KeySet::new();
    assert!(ks.insert(&sk.kid, &sk.public_key_bytes(), not_before, not_after));
    ks
}

fn setup() -> (SigningKey, KeySet) {
    let sk = SigningKey::generate(KID);
    let ks = keys_with(&sk, 0, u64::MAX);
    (sk, ks)
}

fn hand_signed(sk: &SigningKey, claims: &ActionClaims) -> String {
    let payload = serde_json::to_vec(claims).unwrap();
    let footer = serde_json::json!({ "kid": sk.kid }).to_string();
    PublicToken::sign(&sk.ed25519.secret, &payload, Some(footer.as_bytes()), None).unwrap()
}

#[test]
fn roundtrip() {
    let (sk, ks) = setup();
    let t = mint_action(&sk, &claims()).unwrap();
    assert_eq!(verify_action(&t, &ks, NOW, 0).unwrap(), claims());
}

#[test]
fn egress_token_is_refused_by_verify_action_and_vice_versa() {
    let (sk, ks) = setup();
    let egress = Claims {
        jti: "j".into(),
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
    };
    let et = mint(&sk, &egress).unwrap();
    assert_eq!(verify_action(&et, &ks, NOW, 0), Err(TokenError::Invalid));
    let at = mint_action(&sk, &claims()).unwrap();
    assert_eq!(verify(&at, &ks, NOW), Err(TokenError::Invalid));
}

#[test]
fn unknown_kid_is_refused() {
    let (sk, _) = setup();
    let other = SigningKey::generate("other");
    let ks = keys_with(&other, 0, u64::MAX);
    let t = mint_action(&sk, &claims()).unwrap();
    assert_eq!(verify_action(&t, &ks, NOW, 0), Err(TokenError::Invalid));
}

#[test]
fn tampered_payload_is_refused() {
    let (sk, ks) = setup();
    let t = mint_action(&sk, &claims()).unwrap();
    let mut parts: Vec<String> = t.split('.').map(str::to_string).collect();
    let forged = hand_signed(&SigningKey::generate(KID), &claims());
    parts[2] = forged.split('.').nth(2).unwrap().to_string();
    assert_eq!(
        verify_action(&parts.join("."), &ks, NOW, 0),
        Err(TokenError::Invalid)
    );
}

#[test]
fn key_window_is_enforced_with_leeway() {
    let sk = SigningKey::generate(KID);
    let ks = keys_with(&sk, NOW + 10, NOW + 100);
    let t = mint_action(&sk, &claims()).unwrap();
    assert_eq!(verify_action(&t, &ks, NOW, 0), Err(TokenError::Invalid));
    assert_eq!(
        verify_action(&t, &ks, NOW + 101, 0),
        Err(TokenError::Invalid)
    );
    assert!(verify_action(&t, &ks, NOW, 10).is_ok());
    assert!(verify_action(&t, &ks, NOW + 110, 10).is_ok());
    assert_eq!(
        verify_action(&t, &ks, NOW + 111, 10),
        Err(TokenError::Invalid)
    );
}

#[test]
fn ttl_over_max_is_refused_at_mint_and_verify() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.exp = c.iat + MAX_ACTION_TOKEN_TTL_SECS + 1;
    assert_eq!(mint_action(&sk, &c), Err(MintError::TtlTooLong));
    assert_eq!(
        verify_action(&hand_signed(&sk, &c), &ks, NOW, 0),
        Err(TokenError::Invalid)
    );
    c.exp = c.iat + MAX_ACTION_TOKEN_TTL_SECS;
    assert!(mint_action(&sk, &c).is_ok());
}

#[test]
fn exp_before_iat_is_refused_at_mint_and_verify() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.exp = c.iat - 1;
    assert_eq!(mint_action(&sk, &c), Err(MintError::TtlTooLong));
    assert_eq!(
        verify_action(&hand_signed(&sk, &c), &ks, NOW, 0),
        Err(TokenError::Invalid)
    );
}

#[test]
fn expired_and_future_tokens_still_return_claims() {
    let (sk, ks) = setup();
    let t = mint_action(&sk, &claims()).unwrap();
    assert_eq!(verify_action(&t, &ks, NOW + 10_000, 0).unwrap(), claims());
    assert_eq!(verify_action(&t, &ks, NOW - 500, 0).unwrap(), claims());
}

#[test]
fn the_unattended_fact_roundtrips_and_an_attended_token_does_not_carry_it() {
    let (sk, ks) = setup();
    let unattended = ActionClaims {
        una: true,
        ..claims()
    };
    let t = mint_action(&sk, &unattended).unwrap();
    assert!(verify_action(&t, &ks, NOW, 0).unwrap().una);
    let attended = serde_json::to_string(&claims()).unwrap();
    assert!(!attended.contains("una"), "{attended}");
    assert!(serde_json::to_string(&unattended)
        .unwrap()
        .contains(r#""una":true"#));
}

#[test]
fn a_token_minted_before_the_unattended_fact_existed_is_attended() {
    let (sk, ks) = setup();
    let mut old = serde_json::to_value(claims()).unwrap();
    old.as_object_mut().unwrap().remove("una");
    let footer = serde_json::json!({ "kid": sk.kid }).to_string();
    let t = PublicToken::sign(
        &sk.ed25519.secret,
        old.to_string().as_bytes(),
        Some(footer.as_bytes()),
        None,
    )
    .unwrap();
    assert!(!verify_action(&t, &ks, NOW, 0).unwrap().una);
}
