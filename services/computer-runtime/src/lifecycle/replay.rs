use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::desktop::ProgramStarted;
use crate::execute::input_of;
use crate::machine::VmState;
use crate::store::{VmKey, VmRow};
use crate::vm_programs::VmProgram;

use super::Lifecycle;

const START_PROGRAM_TOOL: &str = "computer@1:start_program";
const CAP_REACHED: &str = "restart_cap_reached";
const NOT_COUNTED: &str = "restart_not_counted";
const MALFORMED: &str = "malformed_record";
const NO_DESKTOP: &str = "desktop_unavailable";
const NO_SESSION: &str = "session_unavailable";
const NO_ANSWER: &str = "daemon_unreachable";

#[derive(Debug, Default)]
pub(super) struct Replayed {
    pub(super) restored: Vec<String>,
    pub(super) failed: Vec<(String, String)>,
}

impl Replayed {
    pub(super) fn fail(&mut self, name: &str, reason: &str) {
        self.failed.push((name.to_owned(), reason.to_owned()));
    }

    fn take(&mut self, answers: Vec<ProgramStarted>) {
        for answer in answers {
            match answer.error {
                None => self.restored.push(answer.name),
                Some(reason) => self.fail(&answer.name, &reason),
            }
        }
    }
}

fn start_args(program: &VmProgram) -> Option<Vec<String>> {
    input_of(START_PROGRAM_TOOL, &program.args).map(|input| input.args)
}

fn startable<'a>(
    programs: &'a [VmProgram],
    out: &mut Replayed,
) -> Vec<(&'a VmProgram, Vec<String>)> {
    let mut startable = Vec::new();
    for program in programs {
        match start_args(program) {
            Some(args) => startable.push((program, args)),
            None => out.fail(&program.name, MALFORMED),
        }
    }
    startable
}

pub(super) struct Started {
    pub(super) agent_id: String,
    pub(super) programs: Vec<VmProgram>,
    pub(super) out: Replayed,
    pub(super) answered: bool,
}

fn by_agent(rows: Vec<VmProgram>) -> BTreeMap<String, Vec<VmProgram>> {
    let mut agents: BTreeMap<String, Vec<VmProgram>> = BTreeMap::new();
    for row in rows {
        agents.entry(row.agent_id.clone()).or_default().push(row);
    }
    agents
}

fn payload(vm: &VmRow, agent_id: &str, programs: &[VmProgram], out: &Replayed) -> Value {
    let previous = programs.iter().map(|p| p.started_by_task_id.as_str()).max();
    let failed: Vec<Value> = out
        .failed
        .iter()
        .map(|(name, reason)| json!({ "name": name, "reason": reason }))
        .collect();
    json!({
        "vm_id": vm.id,
        "agent_id": agent_id,
        "restored": out.restored,
        "failed": failed,
        "previous_task_id": previous,
    })
}

impl Lifecycle {
    pub(super) fn mark_replay_due(&self, vm: &VmRow) {
        self.replays.mark_due(&vm.id);
    }

    pub(super) fn replay_programs(&self, vm: &VmRow) {
        let Some(done) = self.replays.take(vm) else {
            return;
        };
        let (this, mut next) = (self.clone(), Some(vm.clone()));
        tokio::spawn(async move {
            while let Some(vm) = next {
                this.replay_packages_settled(&vm.id).await;
                this.replay(&vm).await;
                next = this.replays.next(&vm.id);
            }
            drop(done);
        });
    }

    pub async fn programs_replayed(&self, vm_id: &str) {
        let ended = self.replays.running(vm_id);
        if let Some(mut ended) = ended {
            while ended.changed().await.is_ok() {}
        }
    }

    async fn replay(&self, vm: &VmRow) {
        let rows = match self.vm_programs.list_programs(vm).await {
            Ok(rows) => rows,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "recorded programs unreadable; none restarted");
                return;
            }
        };
        let mut started = Vec::new();
        for (agent_id, programs) in by_agent(rows) {
            if self.replay_superseded(vm).await {
                return;
            }
            if self.leaves(vm, &agent_id).await {
                self.forget_agent_programs(vm, &agent_id).await;
                continue;
            }
            let (out, answered) = self.replay_agent(vm, &agent_id, &programs).await;
            started.push(Started {
                agent_id,
                programs,
                out,
                answered,
            });
        }
        self.settle_and_report(vm, started).await;
    }

    pub(super) async fn replay_superseded(&self, vm: &VmRow) -> bool {
        let superseded = self.replays.superseded(&vm.id)
            || matches!(self.store.get_by_id(&vm.user_id, &vm.id).await,
                Ok(Some(row)) if row.state == VmState::Starting);
        if superseded {
            tracing::info!(vm_id = %vm.id, "replay superseded by a newer cold boot");
        }
        superseded
    }

    async fn leaves(&self, vm: &VmRow, agent_id: &str) -> bool {
        match self.must_leave(vm, agent_id).await {
            Ok(leaves) => {
                if leaves {
                    tracing::info!(vm_id = %vm.id, agent_id, "recorded programs of a departed agent forgotten");
                }
                leaves
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "program placement unread");
                false
            }
        }
    }

    pub(super) async fn report_replayed(
        &self,
        vm: &VmRow,
        agent_id: &str,
        programs: &[VmProgram],
        out: &Replayed,
    ) {
        tracing::info!(vm_id = %vm.id, agent_id, restored = out.restored.len(),
            failed = out.failed.len(), "recorded programs replayed");
        let event = payload(vm, agent_id, programs, out);
        if let Err(e) = self.vm_programs.append_programs_restored(vm, &event).await {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "programs_restored event lost");
        }
    }

    async fn replay_agent(
        &self,
        vm: &VmRow,
        agent_id: &str,
        programs: &[VmProgram],
    ) -> (Replayed, bool) {
        let mut out = Replayed::default();
        if let Err(status) = self.track_program_start(vm, agent_id).await {
            for program in programs {
                out.fail(&program.name, status.message());
            }
            return (out, false);
        }
        let answered = self.start_recorded(vm, agent_id, programs, &mut out).await;
        (out, answered)
    }

    async fn start_recorded(
        &self,
        vm: &VmRow,
        agent_id: &str,
        programs: &[VmProgram],
        out: &mut Replayed,
    ) -> bool {
        let startable = startable(programs, out);
        if startable.is_empty() {
            return true;
        }
        let session_up = self.session_up(vm, agent_id).await;
        if self.replay_superseded(vm).await {
            return true;
        }
        let starts = self
            .count_restarts(vm, agent_id, startable, session_up, out)
            .await;
        if starts.is_empty() {
            return true;
        }
        self.send_starts(vm, agent_id, &starts, out).await
    }

    async fn count_restarts(
        &self,
        vm: &VmRow,
        agent_id: &str,
        startable: Vec<(&VmProgram, Vec<String>)>,
        session_up: bool,
        out: &mut Replayed,
    ) -> Vec<Vec<String>> {
        let now = self.clock.now_secs();
        let mut starts = Vec::new();
        for (program, args) in startable {
            if !session_up {
                out.fail(
                    &program.name,
                    if program.desktop {
                        NO_DESKTOP
                    } else {
                        NO_SESSION
                    },
                );
                continue;
            }
            let bumped = self
                .vm_programs
                .bump_restart(vm, agent_id, &program.name, now);
            match bumped.await {
                Ok(true) => starts.push(args),
                Ok(false) => out.fail(&program.name, CAP_REACHED),
                Err(e) => {
                    tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "program restart not counted");
                    out.fail(&program.name, NOT_COUNTED);
                }
            }
        }
        starts
    }

    async fn send_starts(
        &self,
        vm: &VmRow,
        agent_id: &str,
        starts: &[Vec<String>],
        out: &mut Replayed,
    ) -> bool {
        let spec = vm.spec();
        let sent = self.desktops.start_programs(&spec, agent_id, starts);
        let answers = match sent.await {
            Ok(answers) => answers,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "recorded programs not started");
                for args in starts {
                    out.fail(&args[0], NO_ANSWER);
                }
                return false;
            }
        };
        out.take(answers);
        true
    }

    async fn session_up(&self, vm: &VmRow, agent_id: &str) -> bool {
        let key = VmKey {
            user_id: vm.user_id.clone(),
            kind: vm.kind,
            agent_id: vm.agent_id.clone(),
        };
        let ensured = self.ensure_desktop(&key, agent_id).await;
        ensured
            .inspect_err(|e| {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "session not up for its programs");
            })
            .is_ok()
    }

    pub(super) async fn end_replayed_start(
        &self,
        vm: &VmRow,
        agent_id: &str,
        answered: bool,
        out: &Replayed,
    ) {
        if !answered {
            return;
        }
        if let Err(e) = self.programs.end_start(vm, agent_id).await {
            tracing::warn!(error = %e, vm_id = %vm.id, "program start not ended; it expires");
        }
        if out.restored.is_empty() {
            self.drop_owner_without_programs(vm, agent_id).await;
        }
    }
}
