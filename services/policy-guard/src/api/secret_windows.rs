//! `ListOpenSecretWindows` and `CloseSecretWindows`: the secrets an agent may use on a VM right
//! now, and the end of one exec's windows (#45). The Guard opens a window itself, inside the
//! decision of the command that uses it (`Store::open_secret_window`); no RPC opens or extends one.
//!
//! The list is for the egress proxy's workload only and is asked per request, never cached. A fact
//! that cannot be read is `UNAVAILABLE`, never "no windows" and never "all windows". The close is
//! for the agent's own SVID: the task must be the caller's, the user and agent come from the
//! Guard's own lookup of the task, and nothing in the request names them.

use guard_proto::guard::v1::{
    CloseSecretWindowsRequest, CloseSecretWindowsResponse, GetAgentPrincipalRequest,
    ListOpenSecretWindowsRequest, ListOpenSecretWindowsResponse,
};
use tonic::Status;

use super::check_egress::principal_status;
use super::convert::{is_ulid, is_user_id, store_err};
use super::Deps;

/// Longest exec id the table accepts (`secret_window.exec_id`).
const EXEC_ID_MAX: usize = 128;

/// Prefix of the credential handle of a user secret.
const USER_HANDLE_PREFIX: &str = "user.";

/// The credential handles of the open windows of `req.agent_id` on `req.vm_id`, after the ids and
/// the agent's ownership are checked. An agent the user does not own is `NOT_FOUND`.
pub async fn list_open(
    d: &Deps,
    req: ListOpenSecretWindowsRequest,
) -> Result<ListOpenSecretWindowsResponse, Status> {
    if !is_user_id(&req.user_id) {
        return Err(Status::invalid_argument("user_id_must_be_ulid"));
    }
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    if !is_ulid(&req.vm_id) {
        return Err(Status::invalid_argument("vm_id_must_be_ulid"));
    }
    let lookup = GetAgentPrincipalRequest {
        user_id: req.user_id.clone(),
        agent_id: req.agent_id.clone(),
    };
    d.principals
        .get_agent_principal(lookup)
        .await
        .map_err(|e| principal_status(&e))?;
    let names = d
        .store
        .open_secret_names(&req.user_id, &req.agent_id, &req.vm_id)
        .await
        .map_err(|e| store_err(&e))?;
    let secret_handles = names
        .into_iter()
        .map(|name| format!("{USER_HANDLE_PREFIX}{name}"))
        .collect();
    Ok(ListOpenSecretWindowsResponse { secret_handles })
}

/// Closes the open windows of `req.exec_id` in `req.task_id`, for the calling agent `caller`. The
/// task must exist and be the caller's; any other task reads as `NOT_FOUND`, so a caller cannot
/// tell another agent's task from an unknown one. Closing none is not an error.
pub async fn close(
    d: &Deps,
    caller: &str,
    req: CloseSecretWindowsRequest,
) -> Result<CloseSecretWindowsResponse, Status> {
    if !is_ulid(&req.task_id) {
        return Err(Status::invalid_argument("task_id_must_be_ulid"));
    }
    if req.exec_id.is_empty() || req.exec_id.len() > EXEC_ID_MAX {
        return Err(Status::invalid_argument("exec_id_invalid"));
    }
    let found = d.store.task_principal(&req.task_id).await;
    let task = found.map_err(|e| store_err(&e))?;
    let task = task
        .filter(|t| t.owner_agent_id.as_deref() == Some(caller))
        .ok_or_else(|| Status::not_found("task_not_found"))?;
    let closed = d
        .store
        .close_secret_windows(&task.user_id, caller, &req.task_id, &req.exec_id)
        .await
        .map_err(|e| store_err(&e))?;
    Ok(CloseSecretWindowsResponse {
        closed: u32::try_from(closed).unwrap_or(u32::MAX),
    })
}
