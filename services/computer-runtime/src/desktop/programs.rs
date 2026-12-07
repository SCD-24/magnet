//! The seam for what the Computer Runtime does to an agent's programs with no action token: its
//! own stops, asking whether any still runs or how the ended ones ended, and starting again the
//! programs it recorded before a cold boot.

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

/// How long one stop of an agent's programs may take. The idle scan waits for it, so a hung daemon
/// must not hold up the other VMs; a stop past this is retried at the next scan.
pub const STOP_PROGRAMS_DEADLINE_S: u64 = 60;
/// How long asking whether an agent has a running program may take, connecting included. The idle
/// scan waits for it once per idle VM, so it stays far below [`STOP_PROGRAMS_DEADLINE_S`]: the
/// daemon only lists units, and an answer that does not come costs nothing but a later scan.
pub const LIST_PROGRAMS_DEADLINE_S: u64 = 5;

/// How long removing a task's scratch folder may take, connecting included. A wake delivers the
/// queued clears one by one off the wake's own path, and the API waits for one; a clear past this is
/// kept and delivered at the next wake.
pub const CLEAR_SCRATCH_DEADLINE_S: u64 = 60;

/// systemd's `Result` of a unit whose main process ended as it should.
const RESULT_SUCCESS: &str = "success";
/// The daemon's refusal of a scratch folder it will not remove (a symlink in the way).
const SCRATCH_REFUSED: &str = "scratch_refused";

/// The daemon's answer to clearing a task's scratch folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchAnswer {
    /// The folder is gone, or there was none.
    Cleared,
    /// The daemon refused the folder (`scratch_refused`): asking again changes nothing.
    Refused,
}

/// The daemon's answer to the start of one recorded program.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramStarted {
    /// The program's name.
    pub name: String,
    /// Why it did not start; `None` when it did.
    pub error: Option<String>,
}

/// How one of an agent's programs ended, as the daemon's systemd records it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramExit {
    /// The program's name.
    pub name: String,
    /// The exit status, or the signal number when it was killed.
    pub exit_status: i32,
    /// systemd's `Result`: `success`, or why the unit failed.
    pub result: String,
}

/// The size and modification time of one program's log file, as the daemon read them: file
/// metadata only, never the content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProgramLogMark {
    /// Size in bytes.
    pub size: i64,
    /// Modification time, nanoseconds since the Unix epoch.
    pub mtime_ns: i64,
}

impl ProgramExit {
    /// Whether the program exited with status 0 and systemd counts that a success; a kill, a
    /// non-zero status or a failed unit is not clean.
    #[must_use]
    pub fn clean(&self) -> bool {
        self.exit_status == 0 && self.result == RESULT_SUCCESS
    }
}

/// The driver's form of the daemon's answer to a scratch clear: `scratch_refused` is its own
/// answer, any other status an error.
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
    /// How each of `agent_id`'s programs on `vm` that no longer runs ended.
    async fn exited_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
    ) -> Result<Vec<ProgramExit>, DriverError>;
    /// The log marks of the programs `names` of `agent_id` on `vm`, by name. A program whose log is
    /// missing, a symlink or unreadable is not in the answer; the daemon's failure is an error.
    async fn program_log_marks(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        names: &[String],
    ) -> Result<BTreeMap<String, ProgramLogMark>, DriverError>;
    /// Starts each of `programs` (the `start_program` input arguments of one program each) for
    /// `agent_id` on `vm`, through the daemon's own start; one answer per program, in order.
    async fn start_programs(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        programs: &[Vec<String>],
    ) -> Result<Vec<ProgramStarted>, DriverError>;
    /// Removes `agent_id`'s scratch folder `~/scratch/<task_id>` on `vm`, within
    /// [`CLEAR_SCRATCH_DEADLINE_S`]. A daemon without the RPC answers an error (`Unimplemented`).
    async fn clear_task_scratch(
        &self,
        vm: &VmSpec,
        agent_id: &str,
        task_id: &str,
    ) -> Result<ScratchAnswer, DriverError>;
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
        // Only the names asked for count, so an answer cannot name a program it was not asked about.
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

    /// Bounded like one `start_program` ([`START_PROGRAM_DEADLINE_S`]): the daemon's work is
    /// short, but it queues behind a stop of the agent's programs.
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
