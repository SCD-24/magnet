#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{
    GetVerifyRequest, GetVerifyResponse, StartVerifyRequest, StartVerifyResponse,
    StopVerifyRequest, StopVerifyResponse,
};
use tonic::{Response, Status};

use crate::api_util::status_of;
use crate::desktop::DesktopManager;

pub(crate) async fn start_verify(
    manager: &DesktopManager,
    req: StartVerifyRequest,
) -> Result<Response<StartVerifyResponse>, Status> {
    start(manager, req, false).await
}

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

pub(crate) async fn get_verify(
    manager: &DesktopManager,
    req: GetVerifyRequest,
) -> Result<Response<GetVerifyResponse>, Status> {
    let status = manager.get_verify(&req.run_id).await;
    status.map(Response::new).map_err(|e| status_of(&e))
}

pub(crate) async fn stop_verify(
    manager: &DesktopManager,
    req: StopVerifyRequest,
) -> Result<Response<StopVerifyResponse>, Status> {
    let stopped = manager.stop_verify(&req.run_id).await;
    stopped.map_err(|e| status_of(&e))?;
    Ok(Response::new(StopVerifyResponse {}))
}

pub(crate) async fn start_checked_verify(
    manager: &DesktopManager,
    req: StartVerifyRequest,
) -> Result<Response<StartVerifyResponse>, Status> {
    start(manager, req, true).await
}
