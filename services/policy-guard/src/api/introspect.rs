//! `IntrospectMcpServer`: lists a registered MCP server's tools for the tool registry. The guard
//! builds and signs the `tools/list` body and dispatches it through the Connector Runner; the
//! page counter travels inside the cursor it hands out. Logs only; no decision row.

use exec_token::{body_hash, Claims, Destination, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
use guard_proto::guard::v1::{
    ExecuteRequest, IntrospectMcpServerRequest, IntrospectMcpServerResponse,
};
use serde_json::{json, Value};
use service_kit::mtls::SpiffeId;
use tonic::Status;

use super::convert::{dispatch_err, new_ulid};
use super::record::TOKEN_ISSUER;
use super::Deps;
use crate::config::TOOL_REGISTRY_WORKLOAD;
use crate::eval::parse_destination;
use crate::token;

/// Tool ref the Connector Runner serves introspection under.
const TOOL_REF: &str = "mcp_introspect@1:list";
/// HTTP method of the introspection request.
const METHOD: &str = "POST";
/// Agent and task id of an introspection, which belongs to no agent or task.
const ZERO_ULID: &str = "00000000000000000000000000";
/// JSON-RPC version of every MCP request.
const JSONRPC_VERSION: &str = "2.0";
/// JSON-RPC method of an MCP tool listing.
const METHOD_TOOLS_LIST: &str = "tools/list";
/// Separates the page number from the server's cursor in the cursor handed to the caller.
const CURSOR_SEP: char = ':';
/// Number of the first page of a listing.
const FIRST_PAGE: u32 = 1;
/// Most pages one chain of cursors may fetch.
pub const MAX_PAGES: u32 = 10;
/// Stable message of the status returned when a listing runs past [`MAX_PAGES`].
const PAGE_LIMIT: &str = "introspection_page_limit";

/// Refuses every workload except the tool registry.
pub fn check_tool_registry(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == TOOL_REGISTRY_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// The RFC 8785 canonical `tools/list` request for `id`; `params.cursor` only when `cursor` is set.
#[must_use]
pub fn tools_list_envelope(id: &str, cursor: &str) -> Vec<u8> {
    let mut envelope = json!({
        "id": id,
        "jsonrpc": JSONRPC_VERSION,
        "method": METHOD_TOOLS_LIST,
    });
    if !cursor.is_empty() {
        envelope["params"] = json!({"cursor": cursor});
    }
    ::action_hash::canonicalize(&envelope)
}

/// The page number and the server's cursor inside the caller's `cursor` (empty: the first page).
fn parse_cursor(cursor: &str) -> Result<(u32, &str), Status> {
    if cursor.is_empty() {
        return Ok((FIRST_PAGE, ""));
    }
    let invalid = || Status::invalid_argument("invalid_cursor");
    let (page, server) = cursor.split_once(CURSOR_SEP).ok_or_else(invalid)?;
    let page: u32 = page.parse().map_err(|_| invalid())?;
    if page <= FIRST_PAGE || server.is_empty() {
        return Err(invalid());
    }
    if page > MAX_PAGES {
        return Err(Status::failed_precondition(PAGE_LIMIT));
    }
    Ok((page, server))
}

/// The cursor for the page after `page`, given the server's `next` cursor (empty on the last page).
fn next_cursor(page: u32, next: &str) -> Result<String, Status> {
    if next.is_empty() {
        return Ok(String::new());
    }
    if page >= MAX_PAGES {
        return Err(Status::failed_precondition(PAGE_LIMIT));
    }
    Ok(format!("{}{CURSOR_SEP}{next}", page + 1))
}

/// Runner error codes passed on verbatim, besides the [`CODE_PREFIXES`] families.
const KNOWN_CODES: [&str; 8] = [
    "mcp_server_request_refused",
    "mcp_protocol_unsupported",
    "connection_needs_attention",
    "mcp_rpc_error",
    "mcp_response_missing",
    "mcp_response_invalid",
    "response_too_large",
    "timeout",
];
/// Runner error code families (`egress_<reason>`, `upstream_<status>`) passed on verbatim.
const CODE_PREFIXES: [&str; 2] = ["egress_", "upstream_"];
/// Runner code of a destination the egress proxy refused as private.
const DESTINATION_PRIVATE: &str = "egress_destination_private";
/// Message of the status for [`DESTINATION_PRIVATE`]: the registry's user-facing code, then the code.
const SERVER_PRIVATE_MESSAGE: &str = "mcp_server_private: egress_destination_private";

/// The status for a runner error `code`, or `None` when `code` is not a known runner code. The
/// message is the code itself: nothing the server sent is ever copied into it.
fn runner_error_status(code: &str) -> Option<Status> {
    if code == DESTINATION_PRIVATE {
        return Some(Status::failed_precondition(SERVER_PRIVATE_MESSAGE));
    }
    let family = CODE_PREFIXES
        .iter()
        .any(|p| code.strip_prefix(p).is_some_and(is_code_suffix));
    (family || KNOWN_CODES.contains(&code)).then(|| Status::failed_precondition(code))
}

/// Whether `s` is non-empty and made of `[a-z0-9_]` only.
fn is_code_suffix(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

/// The tools array (as JSON text) and the server's next cursor of a runner result.
fn parse_page(result: &[u8]) -> Result<(String, String), Status> {
    let invalid = || Status::internal("introspect_result_invalid");
    let Ok(Value::Object(mut top)) = serde_json::from_slice(result) else {
        return Err(invalid());
    };
    if let Some(error) = top.get("error") {
        return Err(error
            .as_str()
            .and_then(runner_error_status)
            .unwrap_or_else(invalid));
    }
    let tools = top
        .remove("tools")
        .filter(Value::is_array)
        .ok_or_else(invalid)?;
    let next = match top.remove("nextCursor") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s,
        Some(_) => return Err(invalid()),
    };
    Ok((tools.to_string(), next))
}

/// Claims of the 60 s token for `body` sent to `dst` with `credential_handle`.
fn claims(user_id: &str, (jti, dst, cred): (&str, Destination, &str), body: &[u8]) -> Claims {
    let now = token::unix_now();
    Claims {
        jti: jti.to_string(),
        iss: TOKEN_ISSUER.to_string(),
        aud: AUDIENCE_EGRESS_PROXY.to_string(),
        sub: ZERO_ULID.to_string(),
        uid: user_id.to_string(),
        tid: ZERO_ULID.to_string(),
        ah: body_hash(body),
        bh: Some(body_hash(body)),
        dst,
        cred: cred.to_string(),
        iat: now,
        exp: now + MAX_TOKEN_TTL_SECS,
        n: 1,
        rd: None,
    }
}

/// Lists one page of the MCP server `req.url`.
pub async fn handle(
    deps: &Deps,
    req: IntrospectMcpServerRequest,
) -> Result<IntrospectMcpServerResponse, Status> {
    let (page, server_cursor) = parse_cursor(&req.cursor)?;
    if req.user_id.is_empty() {
        return Err(Status::invalid_argument("user_id_required"));
    }
    let dst = parse_destination(&req.url, METHOD)
        .ok_or_else(|| Status::invalid_argument("destination_invalid"))?;
    let id = new_ulid();
    let body = tools_list_envelope(&id, server_cursor);
    let claims = claims(&req.user_id, (&id, dst, &req.credential_handle), &body);
    let minted = token::mint(&deps.keyring.current(), &claims, claims.iat).map_err(|_| {
        tracing::error!("introspection token mint failed");
        Status::unavailable("signing_unavailable")
    })?;
    let exec = ExecuteRequest {
        decision_id: id.clone(),
        request_id: id,
        task_id: ZERO_ULID.to_string(),
        agent_id: ZERO_ULID.to_string(),
        user_id: req.user_id,
        tool_ref: TOOL_REF.to_string(),
        destination: req.url,
        credential_handle: req.credential_handle,
        execution_token: minted.token,
        method: METHOD.to_string(),
        request_body: body,
        ..Default::default()
    };
    let result = deps.executor.execute(exec).await.map_err(|e| {
        tracing::warn!(page, "mcp introspection dispatch failed");
        dispatch_err(&e)
    })?;
    let (tools_json, next) = parse_page(&result)?;
    let next_cursor = next_cursor(page, &next)?;
    tracing::info!(
        page,
        tools_bytes = tools_json.len(),
        more = !next_cursor.is_empty(),
        "mcp introspected"
    );
    Ok(IntrospectMcpServerResponse {
        tools_json,
        next_cursor,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(uri: &str) -> Result<(), Status> {
        check_tool_registry(&SpiffeId::parse(uri).unwrap())
    }

    #[test]
    fn only_the_tool_registry_may_call() {
        assert!(check("spiffe://magnet.local/tool-mcp-registry").is_ok());
        let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
        for uri in [
            agent,
            "spiffe://magnet.local/platform-api",
            "spiffe://magnet.local/egress-proxy",
        ] {
            let err = check(uri).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied);
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn envelope_is_canonical_and_carries_the_cursor_only_when_given() {
        let first = tools_list_envelope("ID", "");
        let expected = r#"{"id":"ID","jsonrpc":"2.0","method":"tools/list"}"#;
        assert_eq!(String::from_utf8(first).unwrap(), expected);
        let next = tools_list_envelope("ID", "c1");
        let expected =
            r#"{"id":"ID","jsonrpc":"2.0","method":"tools/list","params":{"cursor":"c1"}}"#;
        assert_eq!(String::from_utf8(next).unwrap(), expected);
    }

    #[test]
    fn cursor_carries_the_page_and_the_server_cursor() {
        assert_eq!(parse_cursor("").unwrap(), (FIRST_PAGE, ""));
        assert_eq!(parse_cursor("2:abc:d").unwrap(), (2, "abc:d"));
        assert_eq!(next_cursor(1, "abc").unwrap(), "2:abc");
        assert_eq!(next_cursor(1, "").unwrap(), "");
    }

    #[test]
    fn malformed_cursors_are_invalid() {
        for bad in ["abc", "x:abc", "1:abc", "0:abc", "2:", ":abc", "-2:abc"] {
            let err = parse_cursor(bad).unwrap_err();
            assert_eq!(err.code(), tonic::Code::InvalidArgument, "{bad}");
        }
    }

    #[test]
    fn a_chain_stops_after_the_page_limit() {
        let last = format!("{MAX_PAGES}:abc");
        assert_eq!(parse_cursor(&last).unwrap(), (MAX_PAGES, "abc"));
        let past = format!("{}:abc", MAX_PAGES + 1);
        let err = parse_cursor(&past).unwrap_err();
        assert_eq!(err.code(), tonic::Code::FailedPrecondition);
        assert_eq!(err.message(), PAGE_LIMIT);
        let err = next_cursor(MAX_PAGES, "more").unwrap_err();
        assert_eq!(err.message(), PAGE_LIMIT);
        assert_eq!(next_cursor(MAX_PAGES, "").unwrap(), "");
    }

    #[test]
    fn page_result_yields_tools_text_and_next_cursor() {
        let (tools, next) = parse_page(br#"{"tools":[{"name":"a"}],"nextCursor":"n"}"#).unwrap();
        assert_eq!(tools, r#"[{"name":"a"}]"#);
        assert_eq!(next, "n");
        let (_, last) = parse_page(br#"{"tools":[]}"#).unwrap();
        assert_eq!(last, "");
    }

    fn error_status(result: &str) -> Status {
        parse_page(result.as_bytes()).unwrap_err()
    }

    #[test]
    fn private_destination_maps_to_the_registry_code_and_the_runner_code() {
        let err = error_status(r#"{"error":"egress_destination_private"}"#);
        assert_eq!(err.code(), tonic::Code::FailedPrecondition);
        assert!(err.message().contains("mcp_server_private"));
        assert!(err.message().contains("destination_private"));
    }

    #[test]
    fn known_runner_codes_pass_through_verbatim() {
        for code in [
            "connection_needs_attention",
            "mcp_protocol_unsupported",
            "mcp_server_request_refused",
            "upstream_502",
            "egress_destination_blocked",
        ] {
            let err = error_status(&format!(r#"{{"error":"{code}"}}"#));
            assert_eq!(err.code(), tonic::Code::FailedPrecondition, "{code}");
            assert_eq!(err.message(), code);
        }
    }

    #[test]
    fn rpc_error_never_carries_the_server_text() {
        let err =
            error_status(r#"{"error":"mcp_rpc_error","code":-32000,"message":"SECRET-TEXT"}"#);
        assert_eq!(err.code(), tonic::Code::FailedPrecondition);
        assert_eq!(err.message(), "mcp_rpc_error");
        assert!(!format!("{err:?}").contains("SECRET-TEXT"));
    }

    #[test]
    fn unknown_or_malformed_errors_stay_invalid() {
        for bad in [
            r#"{"error":"surprise"}"#,
            r#"{"error":"upstream_"}"#,
            r#"{"error":"egress_Bad Text"}"#,
            r#"{"error":3}"#,
            r#"{"error":null}"#,
            r#"{"error":"surprise","tools":[]}"#,
        ] {
            let err = error_status(bad);
            assert_eq!(err.code(), tonic::Code::Internal, "{bad}");
            assert_eq!(err.message(), "introspect_result_invalid");
        }
    }

    #[test]
    fn malformed_page_results_fail_closed() {
        for bad in [
            &b"not json"[..],
            br"[1]",
            br#"{"nextCursor":"n"}"#,
            br#"{"tools":{}}"#,
            br#"{"tools":[],"nextCursor":3}"#,
        ] {
            let err = parse_page(bad).unwrap_err();
            assert_eq!(err.code(), tonic::Code::Internal);
        }
    }
}
