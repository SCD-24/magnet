//! The own-computer RPCs of the `Computer` service: `GetStatus` with its `own_computer`, and
//! `DeleteOwnComputer`.

use guard_proto::computer::v1::{
    DeleteOwnComputerRequest, DeleteOwnComputerResponse, GetStatusRequest, GetStatusResponse,
    OwnComputer,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Code, Request, Response, Status};

use super::auth::{authorize, check_platform_api, ids};
use super::{eta_seconds, lock_of, ComputerService};
use crate::config::ETA_COLD_SECS;
use crate::machine::{DeleteReason, RestorePath, VmKind};
use crate::settings::Placement;
use crate::store::{VmKey, VmRow};

/// `GetStatus` for a placement whose VM was never started: no VM id, version or state, and the
/// cold restore path of `RestorePath::of(None)`. A shared placement always has /shared.
fn never_started(key: &VmKey) -> GetStatusResponse {
    GetStatusResponse {
        user_id: key.user_id.clone(),
        agent_id: key.agent_id.clone().unwrap_or_default(),
        kind: key.kind.to_proto() as i32,
        shared_enabled: matches!(key.kind, VmKind::Shared),
        restore_path: RestorePath::of(None).to_proto() as i32,
        eta_seconds: ETA_COLD_SECS,
        ..GetStatusResponse::default()
    }
}

impl ComputerService {
    /// `GetStatus`: the VM the agent's settings place it on, its input lock and its leftover own
    /// VM. A placement VM that was never started answers `NOT_FOUND` (`vm_not_found`), unless an
    /// own VM is left: then OK with the never-started shape (empty `vm_id`, `VM_STATE_UNSPECIFIED`)
    /// and `own_computer`, so the caller can still offer to delete it.
    pub(super) async fn status_of(
        &self,
        request: Request<GetStatusRequest>,
    ) -> Result<Response<GetStatusResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let own_computer = self.own_computer(&place, &r.agent_id).await?;
        let mut st = match self.lifecycle.status(&place.key).await {
            Err(e) if e.code() == Code::NotFound && own_computer.is_some() => {
                never_started(&place.key)
            }
            row => self.vm_status(row?, &r.agent_id).await?,
        };
        let l = self.lifecycle.control.get(&r.user_id, &r.agent_id).await?;
        st.lock = lock_of(l.state) as i32;
        st.lock_version = l.version;
        st.own_computer = own_computer;
        Ok(Response::new(st))
    }

    /// `GetStatus` for `row`, without the input lock and `own_computer`.
    async fn vm_status(&self, row: VmRow, agent_id: &str) -> Result<GetStatusResponse, Status> {
        let shared_enabled = self.lifecycle.shared_access(&row, agent_id).await?;
        Ok(GetStatusResponse {
            eta_seconds: eta_seconds(&row),
            restore_path: RestorePath::of(Some(row.state)).to_proto() as i32,
            shared_enabled,
            version: row.version,
            state: row.state.to_proto() as i32,
            kind: row.kind.to_proto() as i32,
            agent_id: row.agent_id.unwrap_or_default(),
            user_id: row.user_id,
            vm_id: row.id,
            ..GetStatusResponse::default()
        })
    }

    /// The agent's own (isolated) VM while its settings place it on the shared VM; `None`
    /// when it is placed on its own VM or has none.
    pub(super) async fn own_computer(
        &self,
        place: &Placement,
        agent_id: &str,
    ) -> Result<Option<OwnComputer>, Status> {
        if place.settings.isolated {
            return Ok(None);
        }
        let key = VmKey {
            user_id: place.key.user_id.clone(),
            kind: VmKind::Isolated,
            agent_id: Some(agent_id.to_string()),
        };
        let own = self.lifecycle.store.get(&key).await?;
        Ok(own.map(|row| OwnComputer {
            state: row.state.to_proto() as i32,
            last_active_at: row.last_active_at,
            vm_id: row.id,
        }))
    }

    /// Deletes the agent's own VM for the platform API: `deleted` with the VM's id, or not
    /// deleted when there was none.
    pub(super) async fn delete_own(
        &self,
        request: Request<DeleteOwnComputerRequest>,
    ) -> Result<Response<DeleteOwnComputerResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let reason = DeleteReason::from_proto(r.reason)
            .ok_or_else(|| Status::invalid_argument("reason must be set"))?;
        let vm_id = self
            .lifecycle
            .delete_own_computer(&r.user_id, &r.agent_id, reason)
            .await?;
        Ok(Response::new(DeleteOwnComputerResponse {
            deleted: vm_id.is_some(),
            vm_id: vm_id.unwrap_or_default(),
        }))
    }
}
