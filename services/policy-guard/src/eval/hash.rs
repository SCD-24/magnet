//! Action Hash: SHA-256 over the RFC 8785 (JCS) form of the action.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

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
