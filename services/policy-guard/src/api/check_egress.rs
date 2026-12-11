//! `CheckEgress`: whether an agent's outbound action to a host may proceed without an approval.
//!
//! The egress proxy names the user. The Agent Registry, which reads under the user's row-level
//! security, confirms the agent is theirs; any other agent is refused, never answered
//! `approval_required`. Bundles are not read here: a bundle takes effect through the allowlist rows
//! written for its hosts.

use guard_proto::guard::v1::{
    CheckEgressRequest, CheckEgressResponse, EgressAllowReason, EgressDecision,
    GetAgentPrincipalRequest,
};
use service_kit::host::normalize_host;
use service_kit::mtls::SpiffeId;
use tonic::Status;

use super::convert::{is_ulid, is_user_id, store_err};
use super::egress_key::{checked_port, egress_key, split_key};
use super::gate_switches::load_gate_switches;
use super::Deps;
use crate::clients::ClientError;
use crate::config::GateMode;

/// Workload path of the only service allowed to call `CheckEgress`.
const EGRESS_PROXY_WORKLOAD: &str = "/egress-proxy";
/// Byte Postgres text cannot hold; a host carrying it would fail as a database error.
const NUL: char = '\0';

/// Refuses every workload except the egress proxy.
pub fn check_egress_proxy(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == EGRESS_PROXY_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

pub(super) fn principal_status(e: &ClientError) -> Status {
    match e {
        e if e.is_unavailable() => Status::unavailable("dependency_unavailable"),
        _ => Status::not_found("agent_not_found"),
    }
}

/// The normalized host, refused unless it is exact by `policy.is_exact_host`.
pub(super) async fn exact_host(d: &Deps, host: &str) -> Result<String, Status> {
    let host = normalize_host(host);
    let exact = !host.contains(NUL)
        && d.store
            .is_exact_host(&host)
            .await
            .map_err(|e| store_err(&e))?;
    if exact {
        Ok(host)
    } else {
        Err(Status::invalid_argument("host_not_exact"))
    }
}

/// The egress key of a proxy request's host and port, after the ids, the port and the agent's
/// ownership are checked. The host must be exact on its own: a port arrives only in `port`.
pub(super) async fn checked_key(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
    (host, port): (&str, u32),
) -> Result<String, Status> {
    if !is_user_id(user_id) {
        return Err(Status::invalid_argument("user_id_must_be_ulid"));
    }
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    let port = checked_port(port)?;
    let lookup = GetAgentPrincipalRequest {
        user_id: user_id.to_string(),
        agent_id: agent_id.to_string(),
    };
    // Both lookups are read-only and independent, so they run together; the principal's error is
    // still applied first, so it wins over `host_not_exact`. A refusal from the principal returns
    // at once and drops the host read: it must not wait for the store, whose pool can take 30 s to
    // give up when the database is down or busy (#42).
    let principal = async {
        d.principals
            .get_agent_principal(lookup)
            .await
            .map_err(|e| principal_status(&e))
    };
    tokio::pin!(principal);
    let host_read = exact_host(d, host);
    tokio::pin!(host_read);
    let mut host_early = None;
    let found = loop {
        tokio::select! {
            found = &mut principal => break found,
            read = &mut host_read, if host_early.is_none() => host_early = Some(read),
        }
    };
    found?;
    let host = match host_early {
        Some(read) => read,
        None => host_read.await,
    };
    Ok(egress_key(&host?, port))
}

/// Whether the user holds the agent's computer lock. Only enforce mode lets it allow, so other
/// modes do not read the lock at all.
async fn user_holds_lock(d: &Deps, user_id: &str, agent_id: &str) -> Result<bool, Status> {
    if d.gate_mode != GateMode::Enforce {
        return Ok(false);
    }
    d.store
        .control_held_by_user(user_id, agent_id)
        .await
        .map_err(|e| store_err(&e))
}

/// Why a host that no row allows may still be reached in enforce mode: on a web key the user holds
/// the agent's lock, or a switch lifts the gate; on a non-web key only a skip-all lifts it. The
/// user's skip-all and the agent's both answer `skip_all`. A failed read of the switches answers
/// none, so the proxy asks.
async fn lift_reason(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
    web: bool,
) -> Result<Option<EgressAllowReason>, Status> {
    // This allow assumes the traffic is the user's browser. A background program started with
    // start_program keeps running during a hold and carries the same agent identity, so it could
    // reach any host during a hold. Program traffic must be told apart from desktop traffic before
    // enforce is turned on.
    if web && user_holds_lock(d, user_id, agent_id).await? {
        return Ok(Some(EgressAllowReason::UserControl));
    }
    let switches = load_gate_switches(d, user_id, agent_id).await;
    Ok(if switches.skips_all() {
        Some(EgressAllowReason::SkipAll)
    } else if web && switches.agent_override {
        Some(EgressAllowReason::AgentOverride)
    } else {
        None
    })
}

/// Answers `allow` or `approval_required` for the egress key of `req.host` and `req.port`, after
/// the agent's ownership check. A skip-all lifts every key, a web key (a bare host) and a non-web
/// `host:port` key alike; the user-held computer lock and the agent's override lift web keys only,
/// so a non-web key otherwise needs its own allowlist row or run grant. An allow for a user-held
/// computer lock carries reason `user_control`, one a switch made carries `skip_all` (the user's or
/// the agent's) or `agent_override`; neither writes a grant.
pub async fn handle(d: &Deps, req: CheckEgressRequest) -> Result<CheckEgressResponse, Status> {
    let target = (req.host.as_str(), req.port);
    let key = checked_key(d, &req.user_id, &req.agent_id, target).await?;
    let allowed = d
        .store
        .egress_allowed(&req.user_id, &req.agent_id, &key)
        .await
        .map_err(|e| store_err(&e))?;
    let lifted = if allowed {
        Some(EgressAllowReason::Unspecified)
    } else {
        let web = split_key(&key).1 == 0;
        lift_reason(d, &req.user_id, &req.agent_id, web).await?
    };
    let (decision, reason) = match lifted {
        Some(reason) => (EgressDecision::Allow, reason),
        None => (
            EgressDecision::ApprovalRequired,
            EgressAllowReason::Unspecified,
        ),
    };
    Ok(CheckEgressResponse {
        decision: decision as i32,
        reason: reason as i32,
    })
}
