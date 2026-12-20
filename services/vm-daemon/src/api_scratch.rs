#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{ClearTaskScratchRequest, ClearTaskScratchResponse};
use tonic::{Response, Status};

use crate::api_util::status_of;
use crate::desktop::{DesktopManager, ScratchCleared};

pub(crate) const SCRATCH_REFUSED: &str = "scratch_refused";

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
