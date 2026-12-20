use serde_json::{json, Value};
use tonic::Status;

use crate::desktop::{AgentInput, AgentOutput, InputError};
use crate::execute::{ActionRequest, Input};
use crate::keep_awake::KeepAwakeRow;
use crate::store::VmRow;
use crate::vm_programs::VmProgram;

use super::programs::{RUN_JOB_KIND, START_PROGRAM_KIND, STOP_PROGRAM_KIND};
use super::Lifecycle;

const KEEP_PROGRAM_AWAKE_KIND: &str = "keep_program_awake";
const START_MINUTES_KEY: &str = "keep_awake_minutes";
const KEEP_MINUTES_KEY: &str = "minutes";
const OUT_OF_RANGE: &str = "keep_awake_minutes_out_of_range";
const RUN_JOB_OUT_OF_RANGE: &str = "run_job_minutes_out_of_range";
const RUN_JOB_MINUTES_ARG: usize = 2;
const RUN_JOB_HOLD_MARGIN_S: i64 = 120;
const SECS_PER_MINUTE: i64 = 60;

fn out_of_range() -> Status {
    Status::invalid_argument(OUT_OF_RANGE)
}

fn requested_minutes(kind: &str, arguments: &[u8]) -> Result<Option<i64>, Status> {
    let key = match kind {
        START_PROGRAM_KIND => START_MINUTES_KEY,
        KEEP_PROGRAM_AWAKE_KIND => KEEP_MINUTES_KEY,
        _ => return Ok(None),
    };
    let arguments: Value = serde_json::from_slice(arguments).map_err(|_| out_of_range())?;
    match arguments.get(key) {
        None if kind == START_PROGRAM_KIND => Ok(None),
        minutes => minutes
            .and_then(Value::as_i64)
            .map(Some)
            .ok_or_else(out_of_range),
    }
}

fn job_minutes(args: &[String]) -> Option<i64> {
    args.get(RUN_JOB_MINUTES_ARG)?.parse().ok()
}

fn answered_running(output: &AgentOutput) -> Option<bool> {
    let answer: Value = serde_json::from_slice(&output.result).ok()?;
    answer.get("running")?.as_bool()
}

fn answer_of(name: &str, running: bool, check_at: Option<i64>) -> Value {
    let mut answer = json!({ "name": name, "running": running });
    if let Some(check_at) = check_at {
        answer["check_at"] = json!(check_at);
    }
    answer
}

impl Lifecycle {
    pub(super) fn refuse_keep_awake_out_of_range(
        &self,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<(), Status> {
        let limits = self.keep_awake_limits;
        match requested_minutes(input.kind, &req.arguments)? {
            Some(m) if !(limits.min_minutes..=limits.max_minutes).contains(&m) => {
                Err(out_of_range())
            }
            _ => Ok(()),
        }
    }

    pub(super) fn refuse_run_job_out_of_range(&self, input: &Input) -> Result<(), Status> {
        if input.kind != RUN_JOB_KIND {
            return Ok(());
        }
        match job_minutes(&input.args) {
            Some(m) if m <= self.keep_awake_limits.run_job_max_minutes => Ok(()),
            _ => Err(Status::invalid_argument(RUN_JOB_OUT_OF_RANGE)),
        }
    }

    pub(super) async fn settle_keep_awake(
        &self,
        vm: &VmRow,
        req: &ActionRequest,
        input: &AgentInput,
        sent: Result<AgentOutput, InputError>,
    ) -> Result<AgentOutput, InputError> {
        let (Ok(output), Some(name)) = (&sent, input.args.first()) else {
            return sent;
        };
        let minutes = requested_minutes(&input.kind, &input.arguments);
        match (input.kind.as_str(), minutes.ok().flatten()) {
            (START_PROGRAM_KIND, Some(minutes)) => {
                self.renew_keep_awake(vm, req, name, minutes).await;
            }
            (RUN_JOB_KIND, _) => self.hold_for_job(vm, req, name, &input.args).await,
            (STOP_PROGRAM_KIND, _) => self.drop_keep_awake(vm, req, name, "stop_program").await,
            (KEEP_PROGRAM_AWAKE_KIND, Some(minutes)) => {
                let answer = self.answer_keep_awake(vm, req, name, minutes, output).await;
                return Ok(answer.unwrap_or_else(|| output.clone()));
            }
            _ => {}
        }
        sent
    }

    async fn answer_keep_awake(
        &self,
        vm: &VmRow,
        req: &ActionRequest,
        name: &str,
        minutes: i64,
        output: &AgentOutput,
    ) -> Option<AgentOutput> {
        let Some(running) = answered_running(output) else {
            tracing::warn!(vm_id = %vm.id, agent_id = %req.agent_id,
                "keep_program_awake answer unreadable; check time unchanged");
            return None;
        };
        let check_at = if running {
            self.renew_keep_awake(vm, req, name, minutes).await
        } else {
            self.drop_keep_awake(vm, req, name, "program_ended").await;
            None
        };
        let result = answer_of(name, running, check_at).to_string().into_bytes();
        Some(AgentOutput {
            result,
            ..output.clone()
        })
    }

    async fn renew_keep_awake(
        &self,
        vm: &VmRow,
        req: &ActionRequest,
        name: &str,
        minutes: i64,
    ) -> Option<i64> {
        let mut row = self.check_time(vm, &req.agent_id, &req.task_id, name, minutes);
        row.minutes = Some(minutes);
        let check_at = row.check_at;
        let put = self.keep_awake.put_keep_awake(&row).await;
        put.inspect_err(|e| {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %req.agent_id,
                "keep-awake time not recorded");
        })
        .ok()
        .map(|()| check_at)
    }

    async fn hold_for_job(&self, vm: &VmRow, req: &ActionRequest, name: &str, args: &[String]) {
        let Some(minutes) = job_minutes(args) else {
            tracing::warn!(vm_id = %vm.id, agent_id = %req.agent_id,
                "run_job minutes unreadable; keep-awake time not recorded");
            return;
        };
        let mut row = self.check_time(vm, &req.agent_id, &req.task_id, name, minutes);
        row.check_at += RUN_JOB_HOLD_MARGIN_S;
        if let Err(e) = self.keep_awake.put_keep_awake(&row).await {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %req.agent_id,
                "keep-awake time of a job not recorded");
        }
    }

    pub(super) async fn restore_keep_awake(&self, vm: &VmRow, program: &VmProgram) {
        let Some(minutes) = program.keep_awake_minutes else {
            return;
        };
        let (agent_id, task_id) = (&program.agent_id, &program.started_by_task_id);
        let mut row = self.check_time(vm, agent_id, task_id, &program.name, i64::from(minutes));
        row.minutes = Some(i64::from(minutes));
        if let Err(e) = self.keep_awake.put_keep_awake(&row).await {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %agent_id,
                "keep-awake time not restored");
        }
    }

    fn check_time(
        &self,
        vm: &VmRow,
        agent_id: &str,
        task_id: &str,
        name: &str,
        minutes: i64,
    ) -> KeepAwakeRow {
        KeepAwakeRow {
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_owned(),
            user_id: vm.user_id.clone(),
            name: name.to_owned(),
            task_id: task_id.to_owned(),
            check_at: self.clock.now_secs() + minutes * SECS_PER_MINUTE,
            notified_at: 0,
            minutes: None,
            log_mark: None,
            auto_renewals: 0,
        }
    }

    async fn drop_keep_awake(&self, vm: &VmRow, req: &ActionRequest, name: &str, reason: &str) {
        let dropped = (self.keep_awake).drop_keep_awake(&vm.user_id, &vm.id, &req.agent_id, name);
        match dropped.await {
            Ok(()) => tracing::info!(table = "program_keep_awake", vm_id = %vm.id,
                agent_id = %req.agent_id, name, reason, "program record deleted"),
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %req.agent_id,
                "keep-awake time not dropped"),
        }
    }

    pub(super) async fn forget_agent_keep_awake(&self, vm: &VmRow, agent_id: &str) {
        let dropped = (self.keep_awake).drop_agent_keep_awake(&vm.user_id, &vm.id, agent_id);
        match dropped.await {
            Ok(()) => tracing::info!(table = "program_keep_awake", vm_id = %vm.id, agent_id,
                reason = "owner_forgotten", "program record deleted"),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "keep-awake times not dropped");
            }
        }
    }

    pub(super) async fn clear_keep_awake(&self, vm: &VmRow) {
        match self.keep_awake.clear_vm_keep_awake(vm).await {
            Ok(()) => tracing::info!(table = "program_keep_awake", vm_id = %vm.id,
                reason = "cold_boot", "program record deleted"),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "keep-awake times not cleared after a cold boot");
            }
        }
    }
}
