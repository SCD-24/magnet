use guard_proto::computer::v1::{EraseUserComputersRequest, EraseUserComputersResponse};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_executor, user_id};
use super::ComputerService;

fn wire(n: usize) -> i32 {
    i32::try_from(n).unwrap_or(i32::MAX)
}

impl ComputerService {
    pub(super) async fn erase_user_computers_of(
        &self,
        request: Request<EraseUserComputersRequest>,
    ) -> Result<Response<EraseUserComputersResponse>, Status> {
        check_executor(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        let erased = self.lifecycle.erase_user_computers(&r.user_id).await?;
        Ok(Response::new(EraseUserComputersResponse {
            destroyed: wire(erased.destroyed),
            remaining: wire(erased.remaining),
        }))
    }
}
