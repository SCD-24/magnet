//! The seam for what the Computer Runtime does to an agent's programs with no action token: its
//! own stops, and asking whether any still runs.

use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    ListAgentProgramsRequest, ListAgentProgramsResponse, StopAgentProgramsRequest,
};

use super::{deadline, GrpcDesktopDriver};
use crate::driver::{DriverError, VmSpec};

/// How long one stop of an agent's programs may take. The idle scan waits for it, so a hung daemon
/// must not hold up the other VMs; a stop past this is retried at the next scan.
pub const STOP_PROGRAMS_DEADLINE_S: u64 = 60;
/// How long asking whether an agent has a running program may take, connecting included. The idle
/// scan waits for it once per idle VM, so it stays far below [`STOP_PROGRAMS_DEADLINE_S`]: the
/// daemon only lists units, and an answer that does not come costs nothing but a later scan.
pub const LIST_PROGRAMS_DEADLINE_S: u64 = 5;

/// Reaches an agent's programs without an action token.
#[async_trait]
pub trait ProgramDriver: Send + Sync {
    /// Stops every program of `agent_id` on `vm`. Idempotent; an agent with none is done.
    async fn stop_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError>;
    /// Whether `agent_id` has a running program on `vm`; an exited or failed one does not count.
    async fn has_running_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<bool, DriverError>;
    /// The names of `agent_id`'s running programs on `vm`; an exited or failed one is not named.
    async fn running_program_names(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<String>, DriverError>;
}

impl GrpcDesktopDriver {
    /// The daemon's `ListAgentPrograms` answer for `agent_id` on `vm`, within
    /// [`LIST_PROGRAMS_DEADLINE_S`].
    async fn list_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<ListAgentProgramsResponse, DriverError> {
        let ask = async {
            let mut client = self.client(vm).await?;
            let request = ListAgentProgramsRequest {
                agent_id: agent_id.to_string(),
            };
            let answer = client.list_agent_programs(request).await;
            answer.map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))
        };
        let deadline = Some(Duration::from_secs(LIST_PROGRAMS_DEADLINE_S));
        let answer = deadline::within(deadline, ask)
            .await
            .ok_or_else(|| DriverError::new("vm-daemon: list programs deadline exceeded"))??;
        Ok(answer.into_inner())
    }
}

#[async_trait]
impl ProgramDriver for GrpcDesktopDriver {
    async fn stop_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError> {
        let mut client = self.client(vm).await?;
        let call = client.stop_agent_programs(StopAgentProgramsRequest {
            agent_id: agent_id.to_string(),
        });
        let deadline = Some(Duration::from_secs(STOP_PROGRAMS_DEADLINE_S));
        deadline::within(deadline, call)
            .await
            .ok_or_else(|| DriverError::new("vm-daemon: stop programs deadline exceeded"))?
            .map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))?;
        Ok(())
    }

    async fn has_running_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<bool, DriverError> {
        Ok(self.list_programs(vm, agent_id).await?.running)
    }

    async fn running_program_names(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<String>, DriverError> {
        Ok(self.list_programs(vm, agent_id).await?.running_names)
    }
}
