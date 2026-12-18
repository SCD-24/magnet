//! The `EraseUserComputers` RPC: account erasure destroys every VM of a user. It deletes VM
//! files without an action token or a user session, so only the Agent Worker (the erasure
//! worker's identity) may call it.

use guard_proto::computer::v1::{EraseUserComputersRequest, EraseUserComputersResponse};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_executor, user_id};
use super::ComputerService;

/// A count as the wire's `int32`, saturating.
fn wire(n: usize) -> i32 {
    i32::try_from(n).unwrap_or(i32::MAX)
}

impl ComputerService {
    /// `EraseUserComputers`: the caller is checked before anything is read, then the `user_id`
    /// (a ULID, never the system user), then every VM of that user and no other is destroyed.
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
