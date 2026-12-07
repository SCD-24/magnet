//! The `ClearTaskScratch` RPC: removes a task's scratch folder once the task ended. It changes files
//! in a VM without an action token, so only the Agent Runtime may call it. The checks here only
//! refuse early: the VM daemon validates again.

use guard_proto::computer::v1::{
    ClearTaskScratchRequest, ClearTaskScratchResponse, ScratchClearOutcome,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_agent_runtime, ids, is_ulid};
use super::ComputerService;
use crate::lifecycle::ScratchOutcome;

/// The wire form of what a clear did.
fn outcome_of(outcome: ScratchOutcome) -> ScratchClearOutcome {
    match outcome {
        ScratchOutcome::Cleared => ScratchClearOutcome::Cleared,
        ScratchOutcome::Queued => ScratchClearOutcome::Queued,
        ScratchOutcome::NoVm => ScratchClearOutcome::NoVm,
    }
}

impl ComputerService {
    /// `ClearTaskScratch`.
    pub(super) async fn clear_task_scratch_of(
        &self,
        request: Request<ClearTaskScratchRequest>,
    ) -> Result<Response<ClearTaskScratchResponse>, Status> {
        check_agent_runtime(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        if !is_ulid(&r.task_id) {
            return Err(Status::invalid_argument("task_id must be a ULID"));
        }
        let cleared = self
            .lifecycle
            .clear_task_scratch(&r.user_id, &r.agent_id, &r.task_id);
        let outcome = outcome_of(cleared.await?);
        Ok(Response::new(ClearTaskScratchResponse {
            outcome: outcome as i32,
        }))
    }
}
