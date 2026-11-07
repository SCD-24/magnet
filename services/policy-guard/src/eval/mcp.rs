//! Tools of a remote MCP server: the guard builds the JSON-RPC body it signs and dispatches.

use serde_json::{json, Value};

use super::{Decision, STAGE_HARD};

/// Tool-ref prefix of a tool served by a registered MCP server.
pub const MCP_TOOL_PREFIX: &str = "mcp_";

/// JSON-RPC version of every MCP request.
const JSONRPC_VERSION: &str = "2.0";

/// JSON-RPC method of an MCP tool call.
const METHOD_TOOLS_CALL: &str = "tools/call";

/// Whether `tool_ref` names a tool of a remote MCP server.
#[must_use]
pub fn is_mcp_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(MCP_TOOL_PREFIX)
}

/// The server-side `name` of MCP tool `tool_ref` (`None` for any other tool); a BLOCK unless the
/// `proposed` `(destination, credential_handle)` are exactly the tool's `registered` ones.
pub fn bound_tool(
    tool_ref: &str,
    proposed: (&str, &str),
    registered: (&str, &str),
    name: &str,
) -> Result<Option<String>, Decision> {
    if !is_mcp_tool(tool_ref) {
        return Ok(None);
    }
    if name.is_empty() {
        return Err(Decision::block(STAGE_HARD, "mcp_tool_missing"));
    }
    if proposed.0 != registered.0 {
        return Err(Decision::block(STAGE_HARD, "mcp_destination_mismatch"));
    }
    if proposed.1 != registered.1 {
        return Err(Decision::block(STAGE_HARD, "mcp_credential_mismatch"));
    }
    Ok(Some(name.to_string()))
}

/// The RFC 8785 canonical `tools/call` request for decision `id`: `mcp_tool` is the tool's name
/// on the server, `arguments` the caller's arguments, carried only as `params.arguments`.
#[must_use]
pub fn mcp_envelope(id: &str, mcp_tool: &str, arguments: &Value) -> Vec<u8> {
    let envelope = json!({
        "id": id,
        "jsonrpc": JSONRPC_VERSION,
        "method": METHOD_TOOLS_CALL,
        "params": {"name": mcp_tool, "arguments": arguments},
    });
    ::action_hash::canonicalize(&envelope)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_mcp_prefix_is_an_mcp_tool() {
        assert!(is_mcp_tool("mcp_github@1:create_issue"));
        assert!(!is_mcp_tool("mail@1:send"));
        assert!(!is_mcp_tool("xmcp_github@1:create_issue"));
    }

    #[test]
    fn an_mcp_tool_is_bound_to_its_registered_destination_and_credential() {
        let reg = ("https://mcp.example.com/rpc", "h1");
        let bound = bound_tool("mcp_gh@1:list", reg, reg, "list");
        assert_eq!(bound, Ok(Some("list".into())));
        let other = bound_tool("mail@1:send", ("https://x.io/", "h2"), reg, "");
        assert_eq!(other, Ok(None));
        let dst = bound_tool("mcp_gh@1:list", ("https://evil.io/rpc", "h1"), reg, "list");
        assert_eq!(dst.unwrap_err().reason, "mcp_destination_mismatch");
        let cred = bound_tool("mcp_gh@1:list", (reg.0, "h2"), reg, "list");
        assert_eq!(cred.unwrap_err().reason, "mcp_credential_mismatch");
    }

    #[test]
    fn an_mcp_tool_without_a_registered_name_is_blocked_before_binding_checks() {
        let reg = ("https://mcp.example.com/rpc", "h1");
        let missing = bound_tool("mcp_gh@1:list", reg, reg, "");
        assert_eq!(missing.unwrap_err().reason, "mcp_tool_missing");
        let mismatched = bound_tool("mcp_gh@1:list", ("https://evil.io/rpc", "h2"), reg, "");
        assert_eq!(mismatched.unwrap_err().reason, "mcp_tool_missing");
        assert_eq!(bound_tool("mail@1:send", reg, reg, ""), Ok(None));
    }

    #[test]
    fn envelope_is_canonical_with_arguments_only_under_params() {
        let args = json!({"title": "t", "body": "b"});
        let body = mcp_envelope("01HZX0000000000000000000AA", "create_issue", &args);
        let expected = r#"{"id":"01HZX0000000000000000000AA","jsonrpc":"2.0","method":"tools/call","params":{"arguments":{"body":"b","title":"t"},"name":"create_issue"}}"#;
        assert_eq!(String::from_utf8(body).unwrap(), expected);
    }

    #[test]
    fn caller_keys_cannot_reach_the_envelope_top_level() {
        let args = json!({"method": "tools/list", "id": "x", "jsonrpc": "1.0"});
        let body: Value = serde_json::from_slice(&mcp_envelope("d", "n", &args)).unwrap();
        assert_eq!(body["method"], "tools/call");
        assert_eq!(body["id"], "d");
        assert_eq!(body["jsonrpc"], "2.0");
        assert_eq!(body["params"]["arguments"], args);
    }
}
