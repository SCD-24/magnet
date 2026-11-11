//! The computer-settings RPCs of the `Computer` service: reading and saving an agent's settings,
//! `RestartToApply`, `Reset` and `Sleep`. Saving and restarting answer only the Platform API.

use guard_proto::computer::v1::{
    ComputerSettings, GetComputerSettingsRequest, ResetRequest, ResetResponse,
    RestartToApplyRequest, RestartToApplyResponse, SleepRequest, SleepResponse,
    UpdateComputerSettingsRequest,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{authorize, check_platform_api, ids};
use super::ComputerService;
use crate::lifecycle::SettingsView;
use crate::settings::Change;
use crate::size::{SizeFailure, SizeRequest};

fn settings_of(view: &SettingsView) -> ComputerSettings {
    let s = view.settings;
    let (default, max) = (view.limits.default, view.limits.max);
    ComputerSettings {
        isolated: s.isolated,
        shared_enabled: s.shared_enabled,
        root_enabled: s.root_enabled,
        version: s.version,
        vcpus: s.size.vcpus,
        mem_mib: s.size.mem_mib,
        workspace_gib: s.size.workspace_gib,
        default_vcpus: default.vcpus,
        default_mem_mib: default.mem_mib,
        default_workspace_gib: default.workspace_gib,
        max_vcpus: max.vcpus,
        max_mem_mib: max.mem_mib,
        max_workspace_gib: max.workspace_gib,
        booted_vcpus: view.booted.map(|b| b.vcpus),
        booted_mem_mib: view.booted.map(|b| b.mem_mib),
        booted_workspace_gib: view.booted.map(|b| b.workspace_gib),
        size_failure_reason: s.size_failure.map(|f| SizeFailure::as_str(f).to_string()),
        programs_running: view.programs_running,
        agents_on_vm: view.agents_on_vm,
    }
}

impl ComputerService {
    /// `GetComputerSettings`. Only the Platform API gets `programs_running`: it asks the daemon
    /// and may drop an idle owner row, which no other caller's read may do or wait for.
    pub(super) async fn get_settings_of(
        &self,
        request: Request<GetComputerSettingsRequest>,
    ) -> Result<Response<ComputerSettings>, Status> {
        authorize(&request)?;
        let platform_api = check_platform_api(&peer_spiffe_id(&request)?).is_ok();
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let s = self.lifecycle.settings(&r.user_id, &r.agent_id).await?;
        let view = self
            .lifecycle
            .settings_view(&r.user_id, &r.agent_id, s, platform_api);
        Ok(Response::new(settings_of(&view.await?)))
    }

    /// `UpdateComputerSettings`. Once the save committed it answers the saved settings, without
    /// `programs_running` (the GET has it): the daemon is never dialed here.
    pub(super) async fn update_settings_of(
        &self,
        request: Request<UpdateComputerSettingsRequest>,
    ) -> Result<Response<ComputerSettings>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        if r.expected_version < 0 {
            return Err(Status::invalid_argument(
                "expected_version must not be negative",
            ));
        }
        let change = Change {
            isolated: r.isolated,
            shared_enabled: r.shared_enabled,
            root_enabled: r.root_enabled,
            expected_version: r.expected_version,
            size: SizeRequest {
                vcpus: r.vcpus,
                mem_mib: r.mem_mib,
                workspace_gib: r.workspace_gib,
            },
        };
        let s = self
            .lifecycle
            .update_settings(&r.user_id, &r.agent_id, &change)
            .await?;
        let view = self
            .lifecycle
            .saved_settings_view(&r.user_id, &r.agent_id, s);
        Ok(Response::new(settings_of(&view.await)))
    }

    /// `RestartToApply`.
    pub(super) async fn restart_to_apply_of(
        &self,
        request: Request<RestartToApplyRequest>,
    ) -> Result<Response<RestartToApplyResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let row = self
            .lifecycle
            .restart_agent_detached(
                r.user_id,
                r.agent_id,
                r.confirm_stop_programs,
                r.fresh_system_disk,
            )
            .await?;
        Ok(Response::new(RestartToApplyResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    /// `Reset`.
    pub(super) async fn reset_of(
        &self,
        request: Request<ResetRequest>,
    ) -> Result<Response<ResetResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.reset(&place.key).await?;
        Ok(Response::new(ResetResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    /// `Sleep`.
    pub(super) async fn sleep_of(
        &self,
        request: Request<SleepRequest>,
    ) -> Result<Response<SleepResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.sleep(&place.key).await?;
        Ok(Response::new(SleepResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }
}
