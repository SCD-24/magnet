//! Programs started again after a cold boot (reset, lost VMM, renewal, restart, or a restore that
//! booted cold), from their durable record (`computer.vm_program`), with no new decision: the user
//! approved them once. A cold boot marks its VM due ([`Lifecycle::forget_programs`]); once the VM
//! settles RUNNING the replay runs once, on its own task, so it never fails or delays the boot. A
//! warm resume never marks one: its programs never died. One replay runs per VM at a time: a cold
//! boot that settles while one runs waits for it, and the running one stops before its next agent,
//! so each cold boot reports each agent at most once. An agent whose programs must leave the VM
//! ([`Lifecycle::must_leave`]) has its records forgotten and is not reported. Per agent, the start
//! is tracked like an executed one ([`Lifecycle::track_program_start`]), the agent's session is
//! ensured as for a live start (its account, home and `/shared` membership, through
//! [`Lifecycle::ensure_desktop`]), each program is counted against its restart cap
//! ([`crate::vm_programs::RESTART_CAP`]) right before its start is tried. Once every agent's
//! programs are started the replay waits [`REPLAY_SETTLE`](super::replay_settle::REPLAY_SETTLE), once, and asks the daemon which ended
//! meanwhile: those are reported failed with how they ended, the others restored, and a restored
//! program gets its keep-awake time back. Each agent with recorded programs then gets one
//! [`crate::vm_programs::PROGRAMS_RESTORED_EVENT`]. Every failure is logged and reported in that
//! event, never returned.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::desktop::ProgramStarted;
use crate::execute::input_of;
use crate::machine::VmState;
use crate::store::{VmKey, VmRow};
use crate::vm_programs::VmProgram;

use super::Lifecycle;

/// The tool whose recorded arguments a replay derives the daemon's input from, as an executed
/// `start_program` was derived.
const START_PROGRAM_TOOL: &str = "computer@1:start_program";
/// A program over its restart cap.
const CAP_REACHED: &str = "restart_cap_reached";
/// A program whose restart could not be counted.
const NOT_COUNTED: &str = "restart_not_counted";
/// A recorded program whose arguments no longer derive a start.
const MALFORMED: &str = "malformed_record";
/// A desktop program whose agent's desktop could not be brought up.
const NO_DESKTOP: &str = "desktop_unavailable";
/// A program off the desktop whose agent's session could not be set up.
const NO_SESSION: &str = "session_unavailable";
/// Programs the daemon gave no answer for.
const NO_ANSWER: &str = "daemon_unreachable";

/// What came of one agent's recorded programs.
#[derive(Debug, Default)]
pub(super) struct Replayed {
    pub(super) restored: Vec<String>,
    pub(super) failed: Vec<(String, String)>,
}

impl Replayed {
    pub(super) fn fail(&mut self, name: &str, reason: &str) {
        self.failed.push((name.to_owned(), reason.to_owned()));
    }

    /// Takes the daemon's answer to each start.
    fn take(&mut self, answers: Vec<ProgramStarted>) {
        for answer in answers {
            match answer.error {
                None => self.restored.push(answer.name),
                Some(reason) => self.fail(&answer.name, &reason),
            }
        }
    }
}

/// The `start_program` input arguments `program` was recorded with; `None` when they no longer
/// derive one.
fn start_args(program: &VmProgram) -> Option<Vec<String>> {
    input_of(START_PROGRAM_TOOL, &program.args).map(|input| input.args)
}

/// Each of `programs` with the start arguments it was recorded with; one whose arguments no
/// longer derive a start goes to `out` as failed.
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

/// One agent's replay between its starts and its report.
pub(super) struct Started {
    pub(super) agent_id: String,
    pub(super) programs: Vec<VmProgram>,
    pub(super) out: Replayed,
    pub(super) answered: bool,
}

/// `rows` by agent, in order.
fn by_agent(rows: Vec<VmProgram>) -> BTreeMap<String, Vec<VmProgram>> {
    let mut agents: BTreeMap<String, Vec<VmProgram>> = BTreeMap::new();
    for row in rows {
        agents.entry(row.agent_id.clone()).or_default().push(row);
    }
    agents
}

/// The [`crate::vm_programs::PROGRAMS_RESTORED_EVENT`] payload of `agent_id` on `vm`. The previous task is the latest
/// that started one of `programs`: task ids are ULIDs, which sort by time.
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
    /// Marks the programs of `vm`, which just cold-booted, due to start again once it is RUNNING.
    pub(super) fn mark_replay_due(&self, vm: &VmRow) {
        self.replays.mark_due(&vm.id);
    }

    /// Starts again, on its own task, the recorded programs of the RUNNING `vm` when a cold boot
    /// left them due; nothing otherwise, also when another caller already started that replay.
    /// While a replay of `vm` runs, a new one waits for it and then runs on the same task. Each
    /// replay first waits, bounded, for the VM's package reinstall
    /// ([`Self::replay_packages_settled`]).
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

    /// Waits for the replay of `vm_id`'s programs in flight, if any.
    pub async fn programs_replayed(&self, vm_id: &str) {
        let ended = self.replays.running(vm_id);
        if let Some(mut ended) = ended {
            // Errs once the replay dropped its sender, which is its end.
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

    /// Whether a newer cold boot of `vm` is under way or settled while its replay ran: the row is
    /// STARTING again, or the gate knows of one ([`super::replay_gate::ReplayGate::superseded`]).
    /// A failed read counts as no.
    pub(super) async fn replay_superseded(&self, vm: &VmRow) -> bool {
        let superseded = self.replays.superseded(&vm.id)
            || matches!(self.store.get_by_id(&vm.user_id, &vm.id).await,
                Ok(Some(row)) if row.state == VmState::Starting);
        if superseded {
            tracing::info!(vm_id = %vm.id, "replay superseded by a newer cold boot");
        }
        superseded
    }

    /// Whether `agent_id` may have no programs on `vm` ([`Self::must_leave`]). A failed read
    /// counts as no: the replay then reports why it started nothing.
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

    /// Logs what came of `agent_id`'s `programs` on `vm` and appends its event.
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

    /// Starts `agent_id`'s recorded `programs` on `vm` again, as far as the agent may still have
    /// programs there and each one's restart cap allows. Whether the daemon answered comes with
    /// it; the start ends, and the program is confirmed running, in [`Self::settle_and_report`].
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

    /// Has the daemon start `programs`, after the agent's session, as far as each one's arguments
    /// still derive a start and its cap allows. Whether the daemon answered.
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

    /// The start arguments of each of `startable` whose restart is tried now: its session is up
    /// and its cap allows it, counted right here. The others go to `out` as failed.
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

    /// Whether `agent_id`'s session on `vm` is up, ensured through the desktop path as before a
    /// live start: the agent's account, home, `/shared` membership by its live setting, and desktop.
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

    /// Ends the tracked start of `agent_id` on `vm` as an executed start ends: an answered one
    /// ends at once (an unanswered one may still land, so its mark expires), and the owner goes
    /// when nothing runs.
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
