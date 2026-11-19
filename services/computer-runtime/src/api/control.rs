//! The control handlers of the `Computer` service.

use guard_proto::computer::v1::{
    AcquireControlRequest, ControlResponse, GetControlRequest, ReleaseControlRequest,
    RequestControlRequest,
};
use tonic::{Request, Response, Status};

use super::{authorize, ids, lock_of, ComputerService};
use crate::control::{Action, LockRow};

/// The wire form of a control lock row.
fn control_response(row: &LockRow) -> ControlResponse {
    ControlResponse {
        agent_id: row.agent_id.clone(),
        lock: lock_of(row.state) as i32,
        lock_version: row.version,
        expires_at: row.expires_at.unwrap_or(0),
    }
}

/// A request's `expected_version` as the optional version check (0 or less: no check).
fn expected(v: i32) -> Option<i32> {
    (v > 0).then_some(v)
}

impl ComputerService {
    /// Handles `GetControl`.
    pub(super) async fn get_control_of(
        &self,
        request: Request<GetControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let row = self.lifecycle.control.get(&r.user_id, &r.agent_id).await?;
        Ok(Response::new(control_response(&row)))
    }

    /// Handles `AcquireControl`.
    pub(super) async fn acquire_control_of(
        &self,
        request: Request<AcquireControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .control
            .apply(
                &r.user_id,
                &r.agent_id,
                Action::TakeOver,
                expected(r.expected_version),
            )
            .await?;
        Ok(Response::new(control_response(&row)))
    }

    /// Handles `ReleaseControl`.
    pub(super) async fn release_control_of(
        &self,
        request: Request<ReleaseControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .control
            .apply(
                &r.user_id,
                &r.agent_id,
                Action::HandBack,
                expected(r.expected_version),
            )
            .await?;
        Ok(Response::new(control_response(&row)))
    }

    /// Handles `RequestControl`.
    pub(super) async fn request_control_of(
        &self,
        request: Request<RequestControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .control
            .apply(&r.user_id, &r.agent_id, Action::Request, None)
            .await?;
        Ok(Response::new(control_response(&row)))
    }
}
