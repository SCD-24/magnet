//! Shared canonicalization and Action Hash vectors (`testdata/vectors.json`). The TypeScript side
//! (`services/agent-worker/src/guard/jcs.vectors.test.ts`) reads the same file, so both
//! implementations are pinned to identical bytes and hashes.

use action_hash::{
    action_hash, action_hash_value, canonical_arguments, canonicalize, HashInput, KIND_TOOL_CALL,
};
use serde_json::Value;
use sha2::Digest;

fn vectors() -> Value {
    let text = include_str!("../testdata/vectors.json");
    serde_json::from_str(text).expect("vectors.json is valid JSON")
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key]
        .as_str()
        .unwrap_or_else(|| panic!("missing string {key}"))
}

fn array<'a>(doc: &'a Value, key: &str) -> &'a [Value] {
    doc[key]
        .as_array()
        .unwrap_or_else(|| panic!("missing array {key}"))
}

#[test]
fn canonical_forms_and_hashes_match_the_shared_vectors() {
    let doc = vectors();
    let envelope = &doc["envelope"];
    let cases = array(&doc, "cases");
    assert!(cases.len() > 30);
    for case in cases {
        let name = text(case, "name");
        let parsed: Value = serde_json::from_str(text(case, "input"))
            .unwrap_or_else(|e| panic!("{name}: input does not parse: {e}"));
        let canonical = canonicalize(&parsed);
        assert_eq!(
            String::from_utf8(canonical.clone()).unwrap(),
            text(case, "canonical"),
            "{name}: canonical form"
        );
        assert_eq!(
            hex::encode(sha2::Sha256::digest(&canonical)),
            text(case, "canonical_sha256"),
            "{name}: canonical sha256"
        );
        let input = HashInput {
            user_id: text(envelope, "user_id"),
            agent_id: text(envelope, "agent_id"),
            task_id: text(envelope, "task_id"),
            kind: text(envelope, "kind"),
            tool_ref: text(case, "tool_ref"),
            destination: text(envelope, "destination"),
            credential_handle: text(envelope, "credential_handle"),
        };
        assert_eq!(input.kind, KIND_TOOL_CALL);
        let expected = text(case, "action_hash");
        assert_eq!(
            hex::encode(action_hash_value(&input, &parsed)),
            expected,
            "{name}: hash"
        );
        let via_bytes = action_hash(&input, &canonical).unwrap_or_else(|_| panic!("{name}: bytes"));
        assert_eq!(
            hex::encode(via_bytes),
            expected,
            "{name}: hash from canonical bytes"
        );
        assert!(
            canonical_arguments(&canonical).is_ok(),
            "{name}: canonical bytes accepted"
        );
    }
}

#[test]
fn rejected_inputs_are_rejected() {
    let doc = vectors();
    let rejects = array(&doc, "reject");
    assert!(rejects.len() > 10);
    for case in rejects {
        let name = text(case, "name");
        assert!(
            canonical_arguments(text(case, "input").as_bytes()).is_err(),
            "{name}: must be rejected"
        );
    }
}

#[test]
fn integers_beyond_two_pow_53_are_rejected_wherever_they_appear() {
    for bad in [
        r#"{"a":[9007199254740993]}"#,
        r#"{"a":{"b":-9007199254740993}}"#,
        "18446744073709551615",
    ] {
        assert!(canonical_arguments(bad.as_bytes()).is_err(), "{bad}");
    }
    assert!(canonical_arguments(b"9007199254740992").is_ok());
    assert!(canonical_arguments(b"-9007199254740992").is_ok());
}
