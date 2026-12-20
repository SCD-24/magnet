use guard_proto::guard::v1::{
    CloseSecretWindowsRequest, CloseSecretWindowsResponse, GetAgentPrincipalRequest,
    ListOpenSecretWindowsRequest, ListOpenSecretWindowsResponse,
};
use tonic::Status;

use super::check_egress::principal_status;
use super::convert::{is_ulid, is_user_id, store_err};
use super::Deps;

const EXEC_ID_MAX: usize = 128;

const USER_HANDLE_PREFIX: &str = "user.";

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
