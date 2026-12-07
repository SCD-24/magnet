//! The `ClearTaskScratch` handler: removes a task's scratch folder `~/scratch/<task_id>` from the
//! agent's home once the task ended. It takes no Guard token; only the Computer Runtime may call it.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{ClearTaskScratchRequest, ClearTaskScratchResponse};
use tonic::{Response, Status};

use crate::api_util::status_of;
use crate::desktop::{DesktopManager, ScratchCleared};

/// The refusal of a folder the walk will not remove (a symlink in the way).
pub(crate) const SCRATCH_REFUSED: &str = "scratch_refused";

/// Removes the scratch folder `req` names; `FAILED_PRECONDITION` (`scratch_refused`) when the walk
/// refuses it.
pub(crate) async fn clear_task_scratch(
    manager: &DesktopManager,
    req: ClearTaskScratchRequest,
) -> Result<Response<ClearTaskScratchResponse>, Status> {
    let cleared = manager.clear_task_scratch(&req.agent_id, &req.task_id);
    let removed = match cleared.await.map_err(|e| status_of(&e))? {
        ScratchCleared::Removed => true,
        ScratchCleared::Missing => false,
        ScratchCleared::Refused => return Err(Status::failed_precondition(SCRATCH_REFUSED)),
    };
    Ok(Response::new(ClearTaskScratchResponse { removed }))
}

#[cfg(test)]
#[path = "api_scratch_tests.rs"]
mod tests;
