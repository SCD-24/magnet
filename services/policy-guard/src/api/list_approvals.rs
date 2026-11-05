//! `ListAgentApprovals`: one page of the calling user's approvals for an agent.
//!
//! The tenant comes only from the OIDC token the guard validates itself; row-level security
//! confines the query to that user.

use guard_proto::guard::v1::{
    AgentApproval, ListAgentApprovalsRequest, ListAgentApprovalsResponse,
};
use prost_types::Timestamp;
use tonic::Status;

use super::approval::authenticate;
use super::convert::{is_ulid, store_err};
use super::convertible::not_convertible_reason;
use super::Deps;
use crate::store::AgentApprovalRow;

/// Page size used when the request leaves it unset.
const DEFAULT_PAGE_SIZE: i32 = 50;
/// Largest page size served.
const MAX_PAGE_SIZE: i32 = 200;
/// Statuses an approval can have.
const STATUSES: [&str; 5] = ["pending", "approved", "denied", "expired", "consumed"];
/// Microseconds per second.
const MICROS: i64 = 1_000_000;
/// Nanoseconds per microsecond.
const NANOS_PER_MICRO: i64 = 1_000;

fn page_size(raw: i32) -> Result<i64, Status> {
    match raw {
        0 => Ok(i64::from(DEFAULT_PAGE_SIZE)),
        n if n < 0 => Err(Status::invalid_argument("invalid_page_size")),
        n => Ok(i64::from(n.min(MAX_PAGE_SIZE))),
    }
}

fn timestamp(micros: i64) -> Timestamp {
    Timestamp {
        seconds: micros.div_euclid(MICROS),
        nanos: i32::try_from(micros.rem_euclid(MICROS) * NANOS_PER_MICRO).unwrap_or(0),
    }
}

fn to_pb(r: AgentApprovalRow) -> AgentApproval {
    let text = |key: &str| {
        r.action
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    let arguments_json = match r.action.get("arguments") {
        Some(v) if !v.is_null() => v.to_string(),
        _ => String::new(),
    };
    let reason = not_convertible_reason(&r.action);
    AgentApproval {
        convertible: reason.is_none(),
        not_convertible_reason: reason.unwrap_or_default().to_string(),
        tool_ref: text("tool_ref"),
        destination: text("destination"),
        arguments_json,
        id: r.id,
        task_id: r.task_id,
        agent_id: r.agent_id,
        risk_class: r.risk_class,
        action_hash: r.action_hash,
        status: r.status,
        expires_at: r.expires_micros.map(timestamp),
        decided_at: r.decided_micros.map(timestamp),
        // NULL stays absent: unknown, never an empty list that reads as clean.
        origin_json: r.origin.map(|v| v.to_string()),
        destination_gate: r.destination_gate,
    }
}

/// Lists one page of the user's approvals for `req.agent_id`, oldest first.
pub async fn handle(
    d: &Deps,
    req: ListAgentApprovalsRequest,
) -> Result<ListAgentApprovalsResponse, Status> {
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    if !req.page_token.is_empty() && !is_ulid(&req.page_token) {
        return Err(Status::invalid_argument("invalid_page_token"));
    }
    if !req.status.is_empty() && !STATUSES.contains(&req.status.as_str()) {
        return Err(Status::invalid_argument("invalid_status"));
    }
    let limit = page_size(req.page_size)?;
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let status = (!req.status.is_empty()).then_some(req.status.as_str());
    let after = (!req.page_token.is_empty()).then_some(req.page_token.as_str());
    let mut rows = d
        .store
        .list_agent_approvals(&actor.user_id, &req.agent_id, status, after, limit + 1)
        .await
        .map_err(|e| store_err(&e))?;
    let more = rows.len() > usize::try_from(limit).unwrap_or(usize::MAX);
    if more {
        rows.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    }
    let next_page_token = match rows.last() {
        Some(last) if more => last.id.clone(),
        _ => String::new(),
    };
    Ok(ListAgentApprovalsResponse {
        approvals: rows.into_iter().map(to_pb).collect(),
        next_page_token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_size_defaults_clamps_and_rejects_negative() {
        assert_eq!(page_size(0).unwrap(), 50);
        assert_eq!(page_size(7).unwrap(), 7);
        assert_eq!(page_size(1000).unwrap(), 200);
        assert_eq!(
            page_size(-1).unwrap_err().code(),
            tonic::Code::InvalidArgument
        );
    }

    #[test]
    fn timestamp_splits_micros() {
        let t = timestamp(1_700_000_000_123_456);
        assert_eq!((t.seconds, t.nanos), (1_700_000_000, 123_456_000));
    }
}
