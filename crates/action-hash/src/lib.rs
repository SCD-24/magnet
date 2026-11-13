//! Action Hash: SHA-256 over the RFC 8785 (JCS) form of an action. Shared by policy-guard, which
//! records it with every decision, and computer-runtime, which recomputes it before executing
//! the action so both sides hash identically.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// Action kind name of a tool call, as in `guard.v1.ActionKind::ToolCall.as_str_name()`.
pub const KIND_TOOL_CALL: &str = "TOOL_CALL";

/// Fields of the action other than the arguments.
#[derive(Debug, Clone, Copy)]
pub struct HashInput<'a> {
    /// Owner user (from the guard's own task lookup).
    pub user_id: &'a str,
    /// Proposing agent.
    pub agent_id: &'a str,
    /// Task.
    pub task_id: &'a str,
    /// Action kind name.
    pub kind: &'a str,
    /// Tool reference.
    pub tool_ref: &'a str,
    /// Destination.
    pub destination: &'a str,
    /// Credential handle.
    pub credential_handle: &'a str,
}

/// The arguments are not valid canonical JSON.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidArguments;

/// Largest integer magnitude a JS number holds exactly (I-JSON, RFC 7493). The TypeScript side
/// cannot represent anything larger, so such arguments could never hash identically there.
const MAX_EXACT_INTEGER: u64 = 1 << 53;

/// True when every integer in `value` is within the I-JSON exact range.
fn integers_in_range(value: &Value) -> bool {
    match value {
        Value::Number(n) => n.as_u64().map_or_else(
            || {
                n.as_i64()
                    .is_none_or(|i| i.unsigned_abs() <= MAX_EXACT_INTEGER)
            },
            |u| u <= MAX_EXACT_INTEGER,
        ),
        Value::Array(items) => items.iter().all(integers_in_range),
        Value::Object(map) => map.values().all(integers_in_range),
        _ => true,
    }
}

/// RFC 8785 canonical form of `value`. `serde_jcs` orders object keys by UTF-8 bytes, which
/// differs from the RFC's UTF-16 code-unit order (and from the TypeScript side) when a key holds
/// a code point above U+FFFF next to one in U+E000..U+FFFF, so objects are ordered here; scalars
/// still go through `serde_jcs` for its number formatting.
#[must_use]
pub fn canonicalize(value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Array(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_canonical(item, out);
            }
            out.push(b']');
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            out.push(b'{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                out.extend(serde_jcs::to_vec(key).unwrap_or_default());
                out.push(b':');
                write_canonical(item, out);
            }
            out.push(b'}');
        }
        scalar => out.extend(serde_jcs::to_vec(scalar).unwrap_or_default()),
    }
}

/// Parses `bytes` as JSON and requires them to already be RFC 8785 canonical, with every
/// integer within +/-2^53 (the TypeScript side cannot hold more).
pub fn canonical_arguments(bytes: &[u8]) -> Result<Value, InvalidArguments> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| InvalidArguments)?;
    if !integers_in_range(&value) {
        return Err(InvalidArguments);
    }
    if canonicalize(&value) == bytes {
        Ok(value)
    } else {
        Err(InvalidArguments)
    }
}

/// Action Hash of `input` with already-parsed `arguments`.
#[must_use]
pub fn action_hash_value(input: &HashInput<'_>, arguments: &Value) -> [u8; 32] {
    let object = json!({
        "user_id": input.user_id,
        "agent_id": input.agent_id,
        "task_id": input.task_id,
        "kind": input.kind,
        "tool_ref": input.tool_ref,
        "arguments": arguments,
        "destination": input.destination,
        "credential_handle": input.credential_handle,
    });
    Sha256::digest(canonicalize(&object)).into()
}

/// Action Hash of `input` with `arguments` given as canonical JSON bytes.
pub fn action_hash(input: &HashInput<'_>, arguments: &[u8]) -> Result<[u8; 32], InvalidArguments> {
    Ok(action_hash_value(input, &canonical_arguments(arguments)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> HashInput<'static> {
        HashInput {
            user_id: "U",
            agent_id: "A",
            task_id: "T",
            kind: KIND_TOOL_CALL,
            tool_ref: "computer@1:click",
            destination: "",
            credential_handle: "",
        }
    }

    /// Known answers computed with `serde_jcs` 0.1: (input JSON, canonical bytes as hex,
    /// Action Hash under `input()` as hex). Persisted hashes depend on these exact bytes.
    const KNOWN_ANSWERS: [(&str, &str, &str); 4] = [
        (
            "{\"z\":{\"b\":[],\"a\":{}},\"a\":\"x\",\"\u{e9}\":1,\"\u{20ac}\":2,\"\u{1F600}\":3,\"\u{FB33}\":4,\"B\":[{}, []]}",
            "7b2242223a5b7b7d2c5b5d5d2c2261223a2278222c227a223a7b2261223a7b7d2c2262223a5b5d7d2c22c3a9223a312c22e282ac223a322c22f09f9880223a332c22efacb3223a347d",
            "fea6d1af34d6aa4244ae9e450ffc92ba1060baf84d1bc890d1faaf134b6ef172",
        ),
        (
            "\"h\u{e9}llo \u{2028} \u{1F600} \\u0007 \\u001f \\\"q\\\" \\\\ / \u{7f}\"",
            "2268c3a96c6c6f20e280a820f09f9880205c7530303037205c7530303166205c22715c22205c5c202f207f22",
            "9f9f5d44bbbd0bc4acbb5010ea8560115147bc10cb90a46a6e9a81088820ff74",
        ),
        (
            "[1.0, 1e21, -0.0, 0.1, 1e-7, 123.456, 5e-324, 1.7976931348623157e308, 1e20, 0.000001]",
            "5b312c31652b32312c302c302e312c31652d372c3132332e3435362c35652d3332342c312e37393736393331333438363233313537652b3330382c3130303030303030303030303030303030303030302c302e3030303030315d",
            "0fd265577768752cada80c0d27fcb25d93e121d39c04242e0e08e5b075d36ce1",
        ),
        (
            r#"[[], {}, [[]], {"":{}}]"#,
            "5b5b5d2c7b7d2c5b5b5d5d2c7b22223a7b7d7d5d",
            "039c269ef2c9b084c6d25deb46ea61b7df83e093dfcfa5cdb3e133ccf82dd827",
        ),
    ];

    #[test]
    fn canonical_bytes_and_hashes_match_known_answers() {
        for (json, canonical, hash) in KNOWN_ANSWERS {
            let value: Value = serde_json::from_str(json).unwrap();
            assert_eq!(hex::encode(canonicalize(&value)), canonical, "{json}");
            assert_eq!(
                hex::encode(action_hash_value(&input(), &value)),
                hash,
                "{json}"
            );
        }
    }

    #[test]
    fn hash_is_key_order_independent_and_arg_sensitive() {
        let a: Value = serde_json::from_str(r#"{"a":1,"b":{"c":2,"d":3}}"#).unwrap();
        let b: Value = serde_json::from_str(r#"{"b":{"d":3,"c":2},"a":1}"#).unwrap();
        let c: Value = serde_json::from_str(r#"{"a":2,"b":{"c":2,"d":3}}"#).unwrap();
        assert_eq!(
            action_hash_value(&input(), &a),
            action_hash_value(&input(), &b)
        );
        assert_ne!(
            action_hash_value(&input(), &a),
            action_hash_value(&input(), &c)
        );
    }

    #[test]
    fn non_canonical_arguments_are_rejected() {
        assert!(action_hash(&input(), br#"{"a":1,"b":2}"#).is_ok());
        assert!(action_hash(&input(), br#"{"b":2,"a":1}"#).is_err());
        assert!(action_hash(&input(), br#"{"a": 1}"#).is_err());
        assert!(action_hash(&input(), b"not json").is_err());
    }

    #[test]
    fn every_field_is_bound_into_the_hash() {
        let base = action_hash(&input(), b"{}").unwrap();
        let mut other = input();
        other.task_id = "T2";
        assert_ne!(base, action_hash(&other, b"{}").unwrap());
        let mut other = input();
        other.tool_ref = "computer@1:type";
        assert_ne!(base, action_hash(&other, b"{}").unwrap());
        let mut other = input();
        other.destination = "https://x.example/";
        assert_ne!(base, action_hash(&other, b"{}").unwrap());
    }

    #[test]
    fn integers_beyond_2_pow_53_are_rejected_before_hashing() {
        for bytes in [
            &b"[9007199254740993]"[..],
            b"[18446744073709551615]",
            b"[-9223372036854775808]",
            b"{\"a\":[-9007199254740993]}",
        ] {
            assert_eq!(canonical_arguments(bytes), Err(InvalidArguments));
            assert_eq!(action_hash(&input(), bytes), Err(InvalidArguments));
        }
    }

    /// Bytes recorded with `serde_jcs` 0.1; integers up to +/-2^53 must keep these bytes.
    #[test]
    fn integers_within_2_pow_53_keep_their_bytes() {
        let json =
            "[9007199254740992, -9007199254740992, 9007199254740991, -9007199254740991, 0, 1, -1]";
        let value: Value = serde_json::from_str(json).unwrap();
        assert!(canonical_arguments(canonicalize(&value).as_slice()).is_ok());
        assert_eq!(
            hex::encode(canonicalize(&value)),
            "5b393030373139393235343734303939322c2d393030373139393235343734303939322c393030373139393235343734303939312c2d393030373139393235343734303939312c302c312c2d315d"
        );
        assert_eq!(
            hex::encode(action_hash_value(&input(), &value)),
            "fca6597f4482c2343e30a90ba846cea2e503bc4c6dbb19c6e6c976ce42c07c1d"
        );
    }
}
