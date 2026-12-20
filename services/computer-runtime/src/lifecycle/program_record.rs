use std::collections::BTreeSet;

use serde_json::Value;

use crate::desktop::{AgentInput, AgentOutput, InputError};
use crate::execute::ActionRequest;
use crate::store::VmRow;
use crate::vm_programs::VmProgram;

use super::programs::{START_PROGRAM_KIND, STOP_PROGRAM_KIND};
use super::Lifecycle;

const DESKTOP_FLAG: &str = "desktop";
const MINUTES_KEY: &str = "keep_awake_minutes";

impl Lifecycle {
    pub(super) async fn settle_vm_program(
        &self,
        vm: &VmRow,
        req: &ActionRequest,
        input: &AgentInput,
        sent: &Result<AgentOutput, InputError>,
    ) {
        let (Ok(_), Some(name)) = (sent, input.args.first()) else {
            return;
        };
        let kept = match input.kind.as_str() {
            START_PROGRAM_KIND => {
                let row = program_of(vm, req, input, name);
                self.vm_programs.record_program(&row).await
            }
            STOP_PROGRAM_KIND => {
                self.vm_programs
                    .forget_program(vm, &req.agent_id, name)
                    .await
            }
            _ => return,
        };
        match kept {
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, kind = %input.kind, "program record lost");
            }
            Ok(()) if input.kind == STOP_PROGRAM_KIND => {
                tracing::info!(table = "vm_program", vm_id = %vm.id, agent_id = %req.agent_id,
                    name = %name, reason = "stop_program", "program record deleted");
            }
            Ok(()) => {}
        }
    }

    pub(super) async fn forget_exited_programs(&self, vm: &VmRow) {
        let rows = match self.vm_programs.list_programs(vm).await {
            Ok(rows) => rows,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "recorded programs unreadable");
                return;
            }
        };
        let agents: BTreeSet<&str> = rows.iter().map(|r| r.agent_id.as_str()).collect();
        for agent_id in agents {
            self.forget_clean_exits(vm, agent_id).await;
        }
    }

    pub(super) async fn forget_agent_programs(&self, vm: &VmRow, agent_id: &str) {
        let rows = match self.vm_programs.list_programs(vm).await {
            Ok(rows) => rows,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "recorded programs unreadable");
                return;
            }
        };
        for row in rows.iter().filter(|r| r.agent_id == agent_id) {
            let forgot = self.vm_programs.forget_program(vm, agent_id, &row.name);
            match forgot.await {
                Ok(()) => tracing::info!(table = "vm_program", vm_id = %vm.id, agent_id,
                    name = %row.name, reason = "owner_stopped", "program record deleted"),
                Err(e) => {
                    tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "stopped program not forgotten");
                }
            }
        }
    }

    async fn forget_clean_exits(&self, vm: &VmRow, agent_id: &str) {
        let exits = match self.desktops.exited_programs(&vm.spec(), agent_id).await {
            Ok(exits) => exits,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "program exits unknown");
                return;
            }
        };
        for exit in exits.iter().filter(|exit| exit.clean()) {
            self.forget_clean_exit(vm, agent_id, &exit.name).await;
        }
    }

    pub(super) async fn forget_clean_exit(&self, vm: &VmRow, agent_id: &str, name: &str) {
        let forgot = self.vm_programs.forget_program(vm, agent_id, name);
        match forgot.await {
            Ok(()) => tracing::info!(table = "vm_program", vm_id = %vm.id, agent_id,
                name = %name, reason = "clean_exit", "program record deleted"),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "exited program not forgotten");
            }
        }
    }
}

fn program_of(vm: &VmRow, req: &ActionRequest, input: &AgentInput, name: &str) -> VmProgram {
    let args: Value = serde_json::from_slice(&input.arguments).unwrap_or(Value::Null);
    let minutes = args.get(MINUTES_KEY).and_then(Value::as_i64);
    VmProgram {
        vm_id: vm.id.clone(),
        agent_id: req.agent_id.clone(),
        user_id: vm.user_id.clone(),
        name: name.to_owned(),
        command: input.args.get(1).cloned().unwrap_or_default(),
        desktop: input.args.get(2).is_some_and(|flag| flag == DESKTOP_FLAG),
        keep_awake_minutes: minutes.and_then(|m| i32::try_from(m).ok()),
        args,
        started_by_task_id: req.task_id.clone(),
        decision_id: (!req.decision_id.is_empty()).then(|| req.decision_id.clone()),
        restart_count: 0,
        restarts_window_start: None,
    }
}
