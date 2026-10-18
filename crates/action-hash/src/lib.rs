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

/// Parses `bytes` as JSON and requires them to already be RFC 8785 canonical.
pub fn canonical_arguments(bytes: &[u8]) -> Result<Value, InvalidArguments> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| InvalidArguments)?;
    let canonical = serde_jcs::to_vec(&value).map_err(|_| InvalidArguments)?;
    if canonical == bytes {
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
    let jcs = serde_jcs::to_vec(&object).unwrap_or_default();
    Sha256::digest(jcs).into()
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
