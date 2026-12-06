//! `ListWakes` and `CancelWake`: the user's own view of the wakes their agents registered. Both are
//! scoped to the request's user, which names the wakes by the user alone, so both answer only the
//! Platform API; neither touches a VM.

use guard_proto::computer::v1::{
    CancelWakeRequest, CancelWakeResponse, ListWakesRequest, ListWakesResponse, Wake,
    WakeHold as WireHold,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use crate::wake::{HeldWake, WakeHold};

use super::auth::{check_platform_api, ids, is_ulid, user_id};
use super::ComputerService;

/// The wire form of the hold on a due wake.
fn hold_of(hold: WakeHold) -> WireHold {
    WireHold {
        task_id: hold.task_id,
        task_status: hold.task_status,
        task_since: hold.task_since,
        held_secs: hold.held_secs,
        stale: hold.stale,
    }
}

/// The wire form of a pending wake.
fn wake_of(held: HeldWake) -> Wake {
    let HeldWake { wake: row, hold } = held;
    Wake {
        id: row.id,
        agent_id: row.agent_id,
        kind: row.kind.as_str().to_owned(),
        program_name: row.program_name.unwrap_or_default(),
        note: row.note,
        deadline_at: row.deadline_at,
        created_at: row.created_at,
        hold: hold.map(hold_of),
    }
}

impl ComputerService {
    /// `ListWakes`.
    pub(super) async fn list_wakes_of(
        &self,
        request: Request<ListWakesRequest>,
    ) -> Result<Response<ListWakesResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        let agent = (!r.agent_id.is_empty()).then_some(r.agent_id.as_str());
        match agent {
            Some(agent) => ids(&r.user_id, agent)?,
            None => user_id(&r.user_id)?,
        }
        let rows = self.lifecycle.list_wakes_held(&r.user_id, agent).await?;
        let wakes = rows.into_iter().map(wake_of).collect();
        Ok(Response::new(ListWakesResponse { wakes }))
    }

    /// `CancelWake`.
    pub(super) async fn cancel_wake_of(
        &self,
        request: Request<CancelWakeRequest>,
    ) -> Result<Response<CancelWakeResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        if !is_ulid(&r.wake_id) {
            return Err(Status::invalid_argument("wake_id must be a ULID"));
        }
        self.lifecycle.cancel_wake(&r.user_id, &r.wake_id).await?;
        Ok(Response::new(CancelWakeResponse {}))
    }
}
