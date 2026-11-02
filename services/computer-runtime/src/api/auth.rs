//! Caller and id checks of the `Computer` service.

use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Status};

use crate::config::{
    AGENT_WORKER_WORKLOAD, ALLOWED_CALLERS, PLATFORM_API_WORKLOAD, VM_WORKLOAD_PREFIX,
};

/// Length of a ULID string.
const ULID_LEN: usize = 26;

/// The system user id: server-side context only; it must never come from a request.
const SYSTEM_USER_ID: &str = "00000000000000000000000000";
/// Crockford base32 alphabet used by ULIDs.
const ULID_ALPHABET: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Refuses every workload except the Platform API and the Agent Runtime.
pub fn check_caller(peer: &SpiffeId) -> Result<(), Status> {
    if ALLOWED_CALLERS.contains(&peer.workload()) {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the Agent Worker, the only caller of `ExecuteComputerAction`.
pub fn check_executor(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == AGENT_WORKER_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the Platform API, the only caller of `DeleteOwnComputer`.
pub fn check_platform_api(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == PLATFORM_API_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the VM `vm_id` itself (`/vm/<vm_id>`).
pub fn check_vm_caller(peer: &SpiffeId, vm_id: &str) -> Result<(), Status> {
    match peer.workload().strip_prefix(VM_WORKLOAD_PREFIX) {
        Some(id) if !id.is_empty() && id == vm_id => Ok(()),
        _ => Err(Status::permission_denied("caller_not_allowed")),
    }
}

pub(super) fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

pub(crate) fn is_ulid(s: &str) -> bool {
    s.len() == ULID_LEN
        && s.chars().all(|c| ULID_ALPHABET.contains(c))
        && s.starts_with(|c: char| ('0'..='7').contains(&c))
}

/// Validates the `user_id` of a request: a ULID, never the system user.
pub(super) fn user_id(user_id: &str) -> Result<(), Status> {
    if !is_ulid(user_id) || user_id == SYSTEM_USER_ID {
        return Err(Status::invalid_argument("user_id must be a ULID"));
    }
    Ok(())
}

/// Validates the `(user_id, agent_id)` of a request.
pub(super) fn ids(user_id: &str, agent_id: &str) -> Result<(), Status> {
    self::user_id(user_id)?;
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id must be a ULID"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    fn peer(uri: &str) -> Result<(), Status> {
        check_caller(&SpiffeId::parse(uri).unwrap())
    }

    #[test]
    fn platform_api_and_agent_runtime_are_allowed() {
        assert!(peer("spiffe://magnet.local/platform-api").is_ok());
        assert!(peer("spiffe://magnet.local/agent-runtime").is_ok());
    }

    #[test]
    fn only_the_named_vm_may_call_the_shared_file_rpcs() {
        let vm = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_vm_caller(&id(&format!("spiffe://magnet.local/vm/{vm}")), vm).is_ok());
        for uri in [
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAY".to_string(),
            "spiffe://magnet.local/platform-api".to_string(),
            "spiffe://magnet.local/agent-runtime".to_string(),
            format!("spiffe://magnet.local/agent/{vm}"),
            format!("spiffe://magnet.local/vm/{vm}/x"),
        ] {
            let err = check_vm_caller(&id(&uri), vm).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn only_the_agent_worker_may_execute_actions_and_it_may_do_nothing_else() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_executor(&id("spiffe://magnet.local/agent-worker")).is_ok());
        assert!(check_caller(&id("spiffe://magnet.local/agent-worker")).is_err());
        for uri in [
            "spiffe://magnet.local/platform-api",
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
            "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ] {
            let err = check_executor(&id(uri)).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
        }
    }

    #[test]
    fn only_the_platform_api_may_delete_an_own_computer() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_platform_api(&id("spiffe://magnet.local/platform-api")).is_ok());
        for uri in [
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/agent-worker",
        ] {
            let err = check_platform_api(&id(uri)).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn every_other_caller_is_permission_denied() {
        let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
        for uri in [
            agent,
            "spiffe://magnet.local/egress-proxy",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/platform-api/x",
        ] {
            let err = peer(uri).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn every_request_names_a_user_and_an_agent() {
        assert!(ids(USER, AGENT).is_ok());
        for bad in [
            ids(USER, ""),
            ids(USER, "nope"),
            ids("nope", AGENT),
            ids("", ""),
            ids(SYSTEM_USER_ID, AGENT),
        ] {
            assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
        }
    }
}
