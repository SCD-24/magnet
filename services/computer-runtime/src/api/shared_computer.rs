use guard_proto::computer::v1::{
    AnswerOfferRequest, AnswerOfferResponse, AnswerSharedOfferRequest, GetSharedComputerRequest,
    GetSharedComputerResponse, ListPackagesResponse, ListSharedPackagesRequest,
    RestartSharedComputerRequest, RestartToApplyResponse,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_platform_api, user_id};
use super::ComputerService;
use crate::lifecycle::SharedComputer;
use crate::settings::shared_vm;

fn shared_computer_of(view: SharedComputer) -> GetSharedComputerResponse {
    let Some(row) = view.vm else {
        return GetSharedComputerResponse::default();
    };
    GetSharedComputerResponse {
        exists: true,
        state: row.state.to_proto() as i32,
        version: row.version,
        agent_ids: view.agents.into_iter().collect(),
        programs_running: view.programs_running,
        root_agent_ids: view.root_agents,
        booted_vcpus: row.booted.map(|b| b.vcpus),
        booted_mem_mib: row.booted.map(|b| b.mem_mib),
        booted_workspace_gib: row.booted.map(|b| b.workspace_gib),
        vm_id: row.id,
    }
}

impl ComputerService {
    pub(super) async fn get_shared_computer_of(
        &self,
        request: Request<GetSharedComputerRequest>,
    ) -> Result<Response<GetSharedComputerResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        let view = self.lifecycle.shared_computer(&r.user_id).await?;
        Ok(Response::new(shared_computer_of(view)))
    }

    pub(super) async fn restart_shared_computer_of(
        &self,
        request: Request<RestartSharedComputerRequest>,
    ) -> Result<Response<RestartToApplyResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        let row = self
            .lifecycle
            .restart_shared_detached(r.user_id, r.confirm_stop_programs, r.fresh_system_disk)
            .await?;
        Ok(Response::new(RestartToApplyResponse {
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    pub(super) async fn list_shared_packages_of(
        &self,
        request: Request<ListSharedPackagesRequest>,
    ) -> Result<Response<ListPackagesResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        let list = self.package_list_of(&shared_vm(&r.user_id)).await?;
        Ok(Response::new(list))
    }

    pub(super) async fn answer_shared_offer_of(
        &self,
        request: Request<AnswerSharedOfferRequest>,
    ) -> Result<Response<AnswerOfferResponse>, Status> {
        check_platform_api(&peer_spiffe_id(&request)?)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        let key = shared_vm(&r.user_id);
        let answer = AnswerOfferRequest {
            user_id: r.user_id,
            agent_id: String::new(),
            offer_id: r.offer_id,
            reinstall: r.reinstall,
            forget: r.forget,
        };
        let answered = self.answer_detached(&key, &answer).await?;
        Ok(Response::new(answered))
    }
}
