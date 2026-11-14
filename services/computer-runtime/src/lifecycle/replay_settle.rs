//! The settle step of a replay: once every agent's programs are started, the wait and the check
//! of which ended meanwhile, then each agent's confirmation and report.

use std::time::Duration;

use crate::desktop::ProgramExit;
use crate::store::VmRow;

use super::replay::{Replayed, Started};
use super::Lifecycle;

/// How long, once after the programs of a replay were started, they get to die before the replay
/// reports them restored: a program still running by then is confirmed running.
pub(super) const REPLAY_SETTLE: Duration = Duration::from_secs(5);

/// Why a replayed program that `exit` ended is not restored.
fn exited_reason(exit: &ProgramExit) -> String {
    format!(
        "exited: status {}, result {}",
        exit.exit_status, exit.result
    )
}

impl Lifecycle {
    /// Waits [`REPLAY_SETTLE`] once for the whole batch when anything was restored, then confirms
    /// and reports each agent of `started`. The newer cold boot's replay starts and reports an
    /// agent again when it superseded this one.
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

    /// Moves each of `out`'s restored programs that the daemon reports ended to `out` as failed,
    /// with its exit status and systemd result; one that exited cleanly finished its job, so its
    /// record is forgotten and it is neither restored nor failed. Unreadable exits leave them
    /// restored.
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
