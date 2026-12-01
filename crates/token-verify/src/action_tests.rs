//! Unit tests for action-token verification.

use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
use exec_token::{
    body_hash, mint, mint_action, ActionClaims, Claims, Destination, KeySet, SigningKey,
    AUDIENCE_AGENT_COMPUTER, AUDIENCE_EGRESS_PROXY,
};
use serde_json::{json, Value};

use crate::action::{verify, Bound, Refusal, Verified};

const NOW: u64 = 1_000_000;
const TTL: u64 = 120;
const LEEWAY: u64 = 30;
const TOOL: &str = "computer@1:click";

fn args() -> Value {
    json!({ "button": "1" })
}

fn bound(arguments: &Value) -> Bound<'_> {
    Bound {
        agent_id: "agent",
        tool_ref: TOOL,
        destination: "desktop",
        credential_handle: "",
        arguments,
    }
}

fn claims() -> ActionClaims {
    let arguments = args();
    let b = bound(&arguments);
    let input = HashInput {
        user_id: "user",
        agent_id: b.agent_id,
        task_id: "task",
        kind: KIND_TOOL_CALL,
        tool_ref: b.tool_ref,
        destination: b.destination,
        credential_handle: b.credential_handle,
    };
    ActionClaims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_AGENT_COMPUTER.into(),
        sub: "agent".into(),
        uid: "user".into(),
        tid: "task".into(),
        rid: "req".into(),
        did: "dec".into(),
        tool: TOOL.into(),
        ah: hex::encode(action_hash_value(&input, &arguments)),
        iat: NOW,
        exp: NOW + TTL,
        una: false,
    }
}

fn setup() -> (SigningKey, KeySet) {
    let sk = SigningKey::generate("k1");
    let mut ks = KeySet::new();
    assert!(ks.insert(&sk.kid, &sk.public_key_bytes(), 0, u64::MAX));
    (sk, ks)
}

fn token() -> (String, KeySet) {
    let (sk, ks) = setup();
    (mint_action(&sk, &claims()).unwrap(), ks)
}

fn verified() -> Verified {
    let (t, ks) = token();
    verify(&t, &ks, &bound(&args()), NOW, LEEWAY).unwrap()
}

#[test]
fn a_matching_token_is_accepted() {
    let v = verified();
    assert_eq!(v.claims, claims());
    assert!(!v.expired);
    assert!(v.matches_request("user", "task", "req", "dec"));
}

#[test]
fn an_empty_token_is_missing() {
    let (_, ks) = setup();
    assert_eq!(
        verify("", &ks, &bound(&args()), NOW, LEEWAY),
        Err(Refusal::Missing)
    );
}

#[test]
fn a_token_from_an_unknown_key_or_garbage_is_invalid() {
    let (t, _) = token();
    let (_, other) = setup();
    let a = args();
    assert_eq!(
        verify(&t, &other, &bound(&a), NOW, LEEWAY),
        Err(Refusal::Invalid)
    );
    let (_, ks) = setup();
    assert_eq!(
        verify("v4.public.garbage", &ks, &bound(&a), NOW, LEEWAY),
        Err(Refusal::Invalid)
    );
}

#[test]
fn an_egress_token_is_invalid() {
    let (sk, ks) = setup();
    let egress = Claims {
        jti: "j".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_EGRESS_PROXY.into(),
        sub: "agent".into(),
        uid: "user".into(),
        tid: "task".into(),
        ah: claims().ah,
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
    let t = mint(&sk, &egress).unwrap();
    assert_eq!(
        verify(&t, &ks, &bound(&args()), NOW, LEEWAY),
        Err(Refusal::Invalid)
    );
}

#[test]
fn a_token_for_another_action_is_a_mismatch() {
    let (t, ks) = token();
    let a = args();
    let other_args = json!({ "button": "3" });
    let cases = [
        Bound {
            agent_id: "other",
            ..bound(&a)
        },
        Bound {
            tool_ref: "computer@1:move",
            ..bound(&a)
        },
        bound(&other_args),
        Bound {
            destination: "elsewhere",
            ..bound(&a)
        },
        Bound {
            credential_handle: "cred",
            ..bound(&a)
        },
    ];
    for b in &cases {
        assert_eq!(verify(&t, &ks, b, NOW, LEEWAY), Err(Refusal::Mismatch));
    }
}

#[test]
fn the_hash_is_recomputed_not_taken_from_the_token() {
    let (sk, ks) = setup();
    let mut c = claims();
    c.ah = body_hash(b"anything");
    let t = mint_action(&sk, &c).unwrap();
    assert_eq!(
        verify(&t, &ks, &bound(&args()), NOW, LEEWAY),
        Err(Refusal::Mismatch)
    );
    let mut c = claims();
    c.uid = "other-user".into();
    let t = mint_action(&sk, &c).unwrap();
    assert_eq!(
        verify(&t, &ks, &bound(&args()), NOW, LEEWAY),
        Err(Refusal::Mismatch)
    );
}

#[test]
fn expiry_is_flagged_after_exp_plus_leeway() {
    let (t, ks) = token();
    let a = args();
    let at = |now| verify(&t, &ks, &bound(&a), now, LEEWAY).unwrap().expired;
    assert!(!at(NOW + TTL + LEEWAY));
    assert!(at(NOW + TTL + LEEWAY + 1));
}

#[test]
fn matches_request_is_false_on_each_other_id() {
    let v = verified();
    assert!(!v.matches_request("x", "task", "req", "dec"));
    assert!(!v.matches_request("user", "x", "req", "dec"));
    assert!(!v.matches_request("user", "task", "x", "dec"));
    assert!(!v.matches_request("user", "task", "req", "x"));
}

#[test]
fn refusal_codes() {
    assert_eq!(Refusal::Missing.as_str(), "token_missing");
    assert_eq!(Refusal::Invalid.as_str(), "token_invalid");
    assert_eq!(Refusal::Mismatch.as_str(), "token_mismatch");
}
