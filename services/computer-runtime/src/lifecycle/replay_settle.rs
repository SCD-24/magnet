use std::time::Duration;

use crate::desktop::ProgramExit;
use crate::store::VmRow;

use super::replay::{Replayed, Started};
use super::Lifecycle;

pub(super) const REPLAY_SETTLE: Duration = Duration::from_secs(5);

fn exited_reason(exit: &ProgramExit) -> String {
    format!(
        "exited: status {}, result {}",
        exit.exit_status, exit.result
    )
}

impl Lifecycle {
    pub(super) async fn settle_and_report(&self, vm: &VmRow, started: Vec<Started>) {
        if started.iter().any(|s| !s.out.restored.is_empty()) {
            tokio::time::sleep(REPLAY_SETTLE).await;
        }
        for Started {
            agent_id,
            programs,
            mut out,
            answered,
        } in started
        {
            if self.replay_superseded(vm).await {
                return;
            }
            self.drop_early_exits(vm, &agent_id, &mut out).await;
            self.end_replayed_start(vm, &agent_id, answered, &out).await;
            for program in programs.iter().filter(|p| out.restored.contains(&p.name)) {
                self.restore_keep_awake(vm, program).await;
            }
            self.report_replayed(vm, &agent_id, &programs, &out).await;
        }
    }

    async fn drop_early_exits(&self, vm: &VmRow, agent_id: &str, out: &mut Replayed) {
        if out.restored.is_empty() {
            return;
        }
        let exits = match self.desktops.exited_programs(&vm.spec(), agent_id).await {
            Ok(exits) => exits,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "replayed programs not confirmed running");
                return;
            }
        };
        for exit in exits {
            let Some(at) = out.restored.iter().position(|name| *name == exit.name) else {
                continue;
            };
            out.restored.remove(at);
            if exit.clean() {
                self.forget_clean_exit(vm, agent_id, &exit.name).await;
                continue;
            }
            tracing::warn!(vm_id = %vm.id, agent_id, name = %exit.name,
                exit_status = exit.exit_status, result = %exit.result, "replayed program exited at once");
            out.fail(&exit.name, &exited_reason(&exit));
        }
    }
}
