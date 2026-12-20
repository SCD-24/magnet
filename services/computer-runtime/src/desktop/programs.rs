use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{
    ClearTaskScratchRequest, GetProgramLogMarksRequest, ListAgentProgramsRequest,
    ListAgentProgramsResponse, ProgramStart, ProgramStartResult, StartAgentProgramsRequest,
    StopAgentProgramsRequest,
};

use super::{deadline, GrpcDesktopDriver, START_PROGRAM_DEADLINE_S};
use crate::driver::{DriverError, VmSpec};

pub const STOP_PROGRAMS_DEADLINE_S: u64 = 60;
pub const LIST_PROGRAMS_DEADLINE_S: u64 = 5;

pub const CLEAR_SCRATCH_DEADLINE_S: u64 = 60;

const RESULT_SUCCESS: &str = "success";
const SCRATCH_REFUSED: &str = "scratch_refused";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchAnswer {
    Cleared,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramStarted {
    pub name: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramExit {
    pub name: String,
    pub exit_status: i32,
    pub result: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProgramLogMark {
    pub size: i64,
    pub mtime_ns: i64,
}

impl ProgramExit {
    #[must_use]
    pub fn clean(&self) -> bool {
        self.exit_status == 0 && self.result == RESULT_SUCCESS
    }
}

fn scratch_answer_of(answer: Result<(), tonic::Status>) -> Result<ScratchAnswer, DriverError> {
    match answer {
        Ok(()) => Ok(ScratchAnswer::Cleared),
        Err(s) if s.code() == tonic::Code::FailedPrecondition && s.message() == SCRATCH_REFUSED => {
            Ok(ScratchAnswer::Refused)
        }
        Err(s) => Err(DriverError::new(format!("vm-daemon: {}", s.code()))),
    }
}

fn started_of(r: ProgramStartResult) -> ProgramStarted {
    ProgramStarted {
        name: r.name,
        error: (!r.ok).then_some(r.error),
    }
}

#[async_trait]
pub trait ProgramDriver: Send + Sync {
    async fn stop_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<(), DriverError>;
    async fn has_running_programs(&self, vm: &VmSpec, agent_id: &str) -> Result<bool, DriverError>;
    async fn running_program_names(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<String>, DriverError>;
    async fn exited_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<ProgramExit>, DriverError>;
    async fn program_log_marks(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        names: &[String],
    ) -> Result<BTreeMap<String, ProgramLogMark>, DriverError>;
    async fn start_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        programs: &[Vec<String>],
    ) -> Result<Vec<ProgramStarted>, DriverError>;
    async fn clear_task_scratch(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        task_id: &str,
    ) -> Result<ScratchAnswer, DriverError>;
}

impl GrpcDesktopDriver {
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

    async fn exited_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<ProgramExit>, DriverError> {
        let exited = self.list_programs(vm, agent_id).await?.exited.into_iter();
        Ok(exited
            .map(|p| ProgramExit {
                name: p.name,
                exit_status: p.exit_status,
                result: p.result,
            })
            .collect())
    }

    async fn program_log_marks(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        names: &[String],
    ) -> Result<BTreeMap<String, ProgramLogMark>, DriverError> {
        let ask = async {
            let mut client = self.client(vm).await?;
            let request = GetProgramLogMarksRequest {
                agent_id: agent_id.to_string(),
                names: names.to_vec(),
            };
            let answer = client.get_program_log_marks(request).await;
            answer.map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))
        };
        let deadline = Some(Duration::from_secs(LIST_PROGRAMS_DEADLINE_S));
        let answer = deadline::within(deadline, ask)
            .await
            .ok_or_else(|| DriverError::new("vm-daemon: log marks deadline exceeded"))??;
        let marks = answer.into_inner().marks.into_iter();
        let marks = marks.filter(|m| names.contains(&m.name));
        Ok(marks
            .map(|m| {
                let mark = ProgramLogMark {
                    size: m.size,
                    mtime_ns: m.mtime_ns,
                };
                (m.name, mark)
            })
            .collect())
    }

    async fn start_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        programs: &[Vec<String>],
    ) -> Result<Vec<ProgramStarted>, DriverError> {
        let mut client = self.client(vm).await?;
        let programs = programs
            .iter()
            .map(|args| ProgramStart { args: args.clone() });
        let call = client.start_agent_programs(StartAgentProgramsRequest {
            agent_id: agent_id.to_string(),
            programs: programs.collect(),
        });
        let deadline = Some(Duration::from_secs(START_PROGRAM_DEADLINE_S));
        let answer = deadline::within(deadline, call)
            .await
            .ok_or_else(|| DriverError::new("vm-daemon: start programs deadline exceeded"))?
            .map_err(|s| DriverError::new(format!("vm-daemon: {}", s.code())))?;
        let results = answer.into_inner().results.into_iter();
        Ok(results.map(started_of).collect())
    }

    async fn clear_task_scratch(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        task_id: &str,
    ) -> Result<ScratchAnswer, DriverError> {
        let ask = async {
            let mut client = self.client(vm).await?;
            let request = ClearTaskScratchRequest {
                agent_id: agent_id.to_string(),
                task_id: task_id.to_string(),
            };
            Ok::<_, DriverError>(client.clear_task_scratch(request).await)
        };
        let deadline = Some(Duration::from_secs(CLEAR_SCRATCH_DEADLINE_S));
        let answer = deadline::within(deadline, ask)
            .await
            .ok_or_else(|| DriverError::new("vm-daemon: clear scratch deadline exceeded"))??;
        scratch_answer_of(answer.map(|_| ()))
    }
}
