//! Which SVID may call what.
use super::*;

fn check(uri: &str) -> Result<(), Status> {
    check_platform_api(&SpiffeId::parse(uri).unwrap())
}

fn proposer(uri: &str, kind: ActionKind) -> Result<String, Status> {
    let req = ActionRequest {
        kind: kind as i32,
        agent_id: "AGENT".into(),
        ..Default::default()
    };
    proposer_of(&SpiffeId::parse(uri).unwrap(), &req)
}

#[test]
fn agent_runtime_may_only_propose_messages_and_delegations_for_the_request_agent() {
    let rt = "spiffe://magnet.local/agent-runtime";
    assert_eq!(proposer(rt, ActionKind::Message).unwrap(), "AGENT");
    assert_eq!(proposer(rt, ActionKind::Delegate).unwrap(), "AGENT");
    let err = proposer(rt, ActionKind::ToolCall).unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
    assert_eq!(err.message(), "caller_not_allowed");
}

#[test]
fn agents_propose_tool_calls_as_themselves_but_never_messages_or_delegations() {
    let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
    assert_eq!(
        proposer(agent, ActionKind::ToolCall).unwrap(),
        "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    );
    for kind in [ActionKind::Message, ActionKind::Delegate] {
        let err = proposer(agent, kind).unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied);
        assert_eq!(err.message(), "caller_not_allowed");
    }
    let err = proposer("spiffe://magnet.local/egress-proxy", ActionKind::Message).unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
}

#[test]
fn only_platform_api_is_allowed() {
    assert!(check("spiffe://magnet.local/platform-api").is_ok());
    let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
    for uri in [agent, "spiffe://magnet.local/egress-proxy"] {
        let err = check(uri).unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied);
    }
}
