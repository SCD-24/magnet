//! The `Computer` gRPC service.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

mod auth;
mod control;
mod delete;
mod erase;
mod execute;
pub(crate) mod packages;
mod scratch;
mod settings;
mod shared;
mod shared_computer;
mod status;
mod stream;
mod verify;
mod wakes;
mod workspace;

use std::sync::Arc;

use guard_proto::computer::v1::computer_server::{Computer, ComputerServer};
use guard_proto::computer::v1::{
    AcquireControlRequest, AnswerOfferRequest, AnswerOfferResponse, AnswerSharedOfferRequest,
    CancelWakeRequest, CancelWakeResponse, CommitSharedFileRequest, ComputerSettings,
    ControlResponse, DeleteOwnComputerRequest, DeleteOwnComputerResponse, DeleteSharedFileRequest,
    DeleteSharedFileResponse, EnsureRunningRequest, EnsureRunningResponse,
    ExecuteComputerActionRequest, ExecuteComputerActionResponse, ExecuteFileActionRequest,
    ExecuteFileActionResponse, FinishSubAgentWorkspaceRequest, FinishSubAgentWorkspaceResponse,
    ForgetPackageRequest, ForgetPackageResponse, GetComputerSettingsRequest, GetControlRequest,
    GetSharedComputerRequest, GetSharedComputerResponse, GetStatusRequest, GetStatusResponse,
    ListPackagesRequest, ListPackagesResponse, ListSharedChangesRequest, ListSharedChangesResponse,
    ListSharedPackagesRequest, ListWakesRequest, ListWakesResponse, MergeSubAgentWorkspacesRequest,
    MergeSubAgentWorkspacesResponse, MoveSharedFileRequest, OpenStreamRequest, OpenStreamResponse,
    PrepareSubAgentWorkspaceRequest, PrepareSubAgentWorkspaceResponse, PutSharedFileRequest,
    PutSharedFileResponse, ReleaseControlRequest, RequestControlRequest, ResetRequest,
    ResetResponse, RestartSharedComputerRequest, RestartToApplyRequest, RestartToApplyResponse,
    SetPackageSettingsRequest, SetPackageSettingsResponse, SharedFileResponse, SleepRequest,
    SleepResponse, UpdateComputerSettingsRequest,
};
use guard_proto::computer::v1::{
    ClearTaskScratchRequest, ClearTaskScratchResponse, EraseUserComputersRequest,
    EraseUserComputersResponse, GetRepoFactsRequest, GetRepoFactsResponse, GetVerifyRunRequest,
    GetVerifyRunResponse, StartVerifyRunRequest, StartVerifyRunResponse, StopVerifyRunRequest,
    StopVerifyRunResponse,
};
use token_verify::keys::KeyState;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status, Streaming};

use crate::config::DEFAULT_PAUSE_AFTER_SECS;
use crate::files::FileActions;
use crate::lifecycle::Lifecycle;
use crate::shared::SharedFiles;

use auth::{authorize, ids};
pub use auth::{
    check_agent_runtime, check_caller, check_executor, check_platform_api, check_vm_caller,
};
pub use status::{eta_seconds, lock_of};

/// The `Computer` service.
pub struct ComputerService {
    lifecycle: Arc<Lifecycle>,
    shared: Option<Arc<SharedFiles>>,
    files: Option<Arc<FileActions>>,
    keys: Option<Arc<KeyState>>,
    /// Seconds of inactivity before the idle loop pauses a RUNNING VM.
    pause_after: i64,
}

impl ComputerService {
    /// Creates the service.
    #[must_use]
    pub fn new(lifecycle: Arc<Lifecycle>) -> Self {
        Self {
            lifecycle,
            shared: None,
            files: None,
            keys: None,
            pause_after: DEFAULT_PAUSE_AFTER_SECS,
        }
    }

    /// Enables `ExecuteFileAction`; without it the RPC answers `UNAVAILABLE`.
    #[must_use]
    pub fn with_files(mut self, files: Arc<FileActions>) -> Self {
        self.files = Some(files);
        self
    }

    /// Holds the Policy Guard's published key set, which `KeyDistribution` fills; the execute
    /// RPCs verify action tokens against it and answer `UNAVAILABLE` while it is missing or empty.
    #[must_use]
    pub fn with_keys(mut self, keys: Arc<KeyState>) -> Self {
        self.keys = Some(keys);
        self
    }

    /// Enables the shared-file RPCs; without it they answer `UNAVAILABLE`.
    #[must_use]
    pub fn with_shared(mut self, shared: Arc<SharedFiles>) -> Self {
        self.shared = Some(shared);
        self
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> ComputerServer<Self> {
        ComputerServer::new(self)
    }
}

#[tonic::async_trait]
impl Computer for ComputerService {
    async fn ensure_running(
        &self,
        request: Request<EnsureRunningRequest>,
    ) -> Result<Response<EnsureRunningResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let place = self.lifecycle.place(&r.user_id, &r.agent_id).await?;
        let row = self.lifecycle.wake_detached(place.key).await?;
        Ok(Response::new(EnsureRunningResponse {
            eta_seconds: eta_seconds(&row),
            state: row.state.to_proto() as i32,
            version: row.version,
            vm_id: row.id,
        }))
    }

    async fn get_computer_settings(
        &self,
        request: Request<GetComputerSettingsRequest>,
    ) -> Result<Response<ComputerSettings>, Status> {
        self.get_settings_of(request).await
    }

    async fn update_computer_settings(
        &self,
        request: Request<UpdateComputerSettingsRequest>,
    ) -> Result<Response<ComputerSettings>, Status> {
        self.update_settings_of(request).await
    }

    async fn get_status(
        &self,
        request: Request<GetStatusRequest>,
    ) -> Result<Response<GetStatusResponse>, Status> {
        self.status_of(request).await
    }

    type OpenStreamStream = ReceiverStream<Result<OpenStreamResponse, Status>>;

    async fn open_stream(
        &self,
        request: Request<Streaming<OpenStreamRequest>>,
    ) -> Result<Response<Self::OpenStreamStream>, Status> {
        self.open_stream_of(request).await
    }

    async fn get_control(
        &self,
        request: Request<GetControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        self.get_control_of(request).await
    }

    async fn acquire_control(
        &self,
        request: Request<AcquireControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        self.acquire_control_of(request).await
    }

    async fn release_control(
        &self,
        request: Request<ReleaseControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        self.release_control_of(request).await
    }

    async fn request_control(
        &self,
        request: Request<RequestControlRequest>,
    ) -> Result<Response<ControlResponse>, Status> {
        self.request_control_of(request).await
    }

    async fn sleep(
        &self,
        request: Request<SleepRequest>,
    ) -> Result<Response<SleepResponse>, Status> {
        self.sleep_of(request).await
    }

    async fn put_shared_file(
        &self,
        request: Request<PutSharedFileRequest>,
    ) -> Result<Response<PutSharedFileResponse>, Status> {
        self.put_shared(request).await
    }

    async fn commit_shared_file(
        &self,
        request: Request<CommitSharedFileRequest>,
    ) -> Result<Response<SharedFileResponse>, Status> {
        self.commit_shared(request).await
    }

    async fn move_shared_file(
        &self,
        request: Request<MoveSharedFileRequest>,
    ) -> Result<Response<SharedFileResponse>, Status> {
        self.move_shared(request).await
    }

    async fn delete_shared_file(
        &self,
        request: Request<DeleteSharedFileRequest>,
    ) -> Result<Response<DeleteSharedFileResponse>, Status> {
        self.delete_shared(request).await
    }

    async fn delete_own_computer(
        &self,
        request: Request<DeleteOwnComputerRequest>,
    ) -> Result<Response<DeleteOwnComputerResponse>, Status> {
        self.delete_own(request).await
    }

    async fn list_shared_changes(
        &self,
        request: Request<ListSharedChangesRequest>,
    ) -> Result<Response<ListSharedChangesResponse>, Status> {
        self.list_shared(request).await
    }

    async fn execute_computer_action(
        &self,
        request: Request<ExecuteComputerActionRequest>,
    ) -> Result<Response<ExecuteComputerActionResponse>, Status> {
        self.execute_computer(request).await
    }

    async fn execute_file_action(
        &self,
        request: Request<ExecuteFileActionRequest>,
    ) -> Result<Response<ExecuteFileActionResponse>, Status> {
        self.execute_file(request).await
    }

    async fn list_packages(
        &self,
        request: Request<ListPackagesRequest>,
    ) -> Result<Response<ListPackagesResponse>, Status> {
        self.list_packages_of(request).await
    }

    async fn answer_offer(
        &self,
        request: Request<AnswerOfferRequest>,
    ) -> Result<Response<AnswerOfferResponse>, Status> {
        self.answer_offer_of(request).await
    }

    async fn forget_package(
        &self,
        request: Request<ForgetPackageRequest>,
    ) -> Result<Response<ForgetPackageResponse>, Status> {
        self.forget_package_of(request).await
    }

    async fn set_package_settings(
        &self,
        request: Request<SetPackageSettingsRequest>,
    ) -> Result<Response<SetPackageSettingsResponse>, Status> {
        self.set_package_settings_of(request).await
    }

    async fn reset(
        &self,
        request: Request<ResetRequest>,
    ) -> Result<Response<ResetResponse>, Status> {
        self.reset_of(request).await
    }

    async fn restart_to_apply(
        &self,
        request: Request<RestartToApplyRequest>,
    ) -> Result<Response<RestartToApplyResponse>, Status> {
        self.restart_to_apply_of(request).await
    }

    async fn get_shared_computer(
        &self,
        request: Request<GetSharedComputerRequest>,
    ) -> Result<Response<GetSharedComputerResponse>, Status> {
        self.get_shared_computer_of(request).await
    }

    async fn restart_shared_computer(
        &self,
        request: Request<RestartSharedComputerRequest>,
    ) -> Result<Response<RestartToApplyResponse>, Status> {
        self.restart_shared_computer_of(request).await
    }

    async fn list_shared_packages(
        &self,
        request: Request<ListSharedPackagesRequest>,
    ) -> Result<Response<ListPackagesResponse>, Status> {
        self.list_shared_packages_of(request).await
    }

    async fn answer_shared_offer(
        &self,
        request: Request<AnswerSharedOfferRequest>,
    ) -> Result<Response<AnswerOfferResponse>, Status> {
        self.answer_shared_offer_of(request).await
    }

    async fn list_wakes(
        &self,
        request: Request<ListWakesRequest>,
    ) -> Result<Response<ListWakesResponse>, Status> {
        self.list_wakes_of(request).await
    }

    async fn cancel_wake(
        &self,
        request: Request<CancelWakeRequest>,
    ) -> Result<Response<CancelWakeResponse>, Status> {
        self.cancel_wake_of(request).await
    }

    async fn prepare_sub_agent_workspace(
        &self,
        request: Request<PrepareSubAgentWorkspaceRequest>,
    ) -> Result<Response<PrepareSubAgentWorkspaceResponse>, Status> {
        self.prepare_sub_agent_workspace_of(request).await
    }

    async fn finish_sub_agent_workspace(
        &self,
        request: Request<FinishSubAgentWorkspaceRequest>,
    ) -> Result<Response<FinishSubAgentWorkspaceResponse>, Status> {
        self.finish_sub_agent_workspace_of(request).await
    }

    async fn merge_sub_agent_workspaces(
        &self,
        request: Request<MergeSubAgentWorkspacesRequest>,
    ) -> Result<Response<MergeSubAgentWorkspacesResponse>, Status> {
        self.merge_sub_agent_workspaces_of(request).await
    }

    async fn start_verify_run(
        &self,
        request: Request<StartVerifyRunRequest>,
    ) -> Result<Response<StartVerifyRunResponse>, Status> {
        self.start_verify_run_of(request).await
    }

    async fn get_verify_run(
        &self,
        request: Request<GetVerifyRunRequest>,
    ) -> Result<Response<GetVerifyRunResponse>, Status> {
        self.get_verify_run_of(request).await
    }

    async fn stop_verify_run(
        &self,
        request: Request<StopVerifyRunRequest>,
    ) -> Result<Response<StopVerifyRunResponse>, Status> {
        self.stop_verify_run_of(request).await
    }

    async fn get_repo_facts(
        &self,
        request: Request<GetRepoFactsRequest>,
    ) -> Result<Response<GetRepoFactsResponse>, Status> {
        self.get_repo_facts_of(request).await
    }

    async fn clear_task_scratch(
        &self,
        request: Request<ClearTaskScratchRequest>,
    ) -> Result<Response<ClearTaskScratchResponse>, Status> {
        self.clear_task_scratch_of(request).await
    }

    async fn erase_user_computers(
        &self,
        request: Request<EraseUserComputersRequest>,
    ) -> Result<Response<EraseUserComputersResponse>, Status> {
        self.erase_user_computers_of(request).await
    }
}
