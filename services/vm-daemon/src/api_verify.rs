//! The `StartVerify`, `StartCheckedVerify`, `GetVerify` and `StopVerify` handlers: verify runs
//! of an agent's repository at a commit, their checks and results.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{
    GetVerifyRequest, GetVerifyResponse, StartVerifyRequest, StartVerifyResponse,
    StopVerifyRequest, StopVerifyResponse,
};
use tonic::{Response, Status};

use crate::api_util::status_of;
use crate::desktop::DesktopManager;

/// Starts the verify run `req` names and answers its state; a run that is already known answers
/// its current state and nothing starts. `verify_setup_needs_vsock` for a setup on the tcp
/// transport, `verify_queue_full` when too many runs wait. A request that sets an expected hash,
/// a report path or `resolve_only` is refused: only [`start_checked_verify`] honours them.
pub(crate) async fn start_verify(
    manager: &DesktopManager,
    req: StartVerifyRequest,
) -> Result<Response<StartVerifyResponse>, Status> {
    start(manager, req, false).await
}

/// Checks `req` (as a `StartCheckedVerify` when `checked`) and starts its run; see
/// [`start_verify`].
async fn start(
    manager: &DesktopManager,
    req: StartVerifyRequest,
    checked: bool,
) -> Result<Response<StartVerifyResponse>, Status> {
    let spec = if checked {
        DesktopManager::verify_checked_spec(req)
    } else {
        DesktopManager::verify_spec(req)
    };
    let spec = spec.map_err(|e| status_of(&e))?;
    if spec.has_setup() && !manager.verify_setup_allowed() {
        return Err(Status::failed_precondition("verify_setup_needs_vsock"));
    }
    let started = manager.start_verify(spec).await;
    let state = started
        .map_err(|e| status_of(&e))?
        .ok_or_else(|| Status::resource_exhausted("verify_queue_full"))?;
    Ok(Response::new(StartVerifyResponse {
        state: state.into(),
    }))
}

/// Reports the state and results of the verify run `req` names; `VERIFY_STATE_UNKNOWN` for a
/// run the daemon does not know.
pub(crate) async fn get_verify(
    manager: &DesktopManager,
    req: GetVerifyRequest,
) -> Result<Response<GetVerifyResponse>, Status> {
    let status = manager.get_verify(&req.run_id).await;
    status.map(Response::new).map_err(|e| status_of(&e))
}

/// Stops the verify run `req` names; an unknown or finished run is left alone.
pub(crate) async fn stop_verify(
    manager: &DesktopManager,
    req: StopVerifyRequest,
) -> Result<Response<StopVerifyResponse>, Status> {
    let stopped = manager.stop_verify(&req.run_id).await;
    stopped.map_err(|e| status_of(&e))?;
    Ok(Response::new(StopVerifyResponse {}))
}

/// Starts a checked verify run: like [`start_verify`], and the only start that honours
/// `expected_script_sha256`, `resolve_only` and `report_path`. Each command runs only when the
/// script it resolves to in the tree has its expected hash; a `resolve_only` run has no setup
/// and runs nothing.
pub(crate) async fn start_checked_verify(
    manager: &DesktopManager,
    req: StartVerifyRequest,
) -> Result<Response<StartVerifyResponse>, Status> {
    start(manager, req, true).await
}
