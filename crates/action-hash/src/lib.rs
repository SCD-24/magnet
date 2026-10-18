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
}
