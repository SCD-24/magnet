//! Carrying out one authorized action on an agent's VM.

use std::sync::Arc;

use token_verify::input::{is_control_free, is_home_file, is_home_read};
use tonic::Status;

use crate::desktop::{AgentInput, AgentOutput, InputError};
use crate::execute::{
    execute_once, finish_durably, release_claim, ActionRequest, ActionStore, Input, Outcome,
    MAX_RESULT_BYTES,
};
use crate::machine::VmState;
use crate::settings::Settings;
use crate::store::{VmKey, VmRow};

use super::action_gate::needs_current_image;
use super::programs::{RUN_JOB_KIND, START_PROGRAM_KIND};
use super::summary::summarize;
use super::{driver_status, vm_busy, Lifecycle};

/// The reason the Policy Guard writes on the decision of an agent's own restart of a program in a
/// continuation. Source of truth: `REASON_RESTART_CONTINUATION` in
/// services/policy-guard/src/eval/hard.rs:94.
const REASON_RESTART_CONTINUATION: &str = "restart_continuation";
/// Error of an action whose VM is not running after preparation; it consumes the decision.
const VM_NOT_RUNNING: &str = "vm_not_running";
/// Display sent with a control-free input: it has no desktop, and the daemon ignores this.
const CONTROL_FREE_DISPLAY: i32 = 0;
/// Kind of an action that runs a shell command as the agent's user.
pub(super) const EXEC_KIND: &str = "exec";
/// Kind of an action that runs a shell command as root; only when the agent's settings allow it.
pub(super) const EXEC_ROOT_KIND: &str = "exec_root";
/// Kind of an action that reads a web page in the VM; it boots the VM but needs no desktop.
const READ_PAGE_KIND: &str = "read_page";
/// Error of an `exec_root` while the agent's `root_enabled` is off; it consumes nothing.
const ROOT_NOT_ENABLED: &str = "root_not_enabled";
/// The answer when the root taint of a VM cannot be written, so no root command was sent.
const ROOT_TAINT_NOT_RECORDED: &str = "root_taint_not_recorded";
/// Error of a home input, a `run_job` or an `exec` with options while the VM is off the target
/// image, whose daemon may not know them; it consumes nothing.
const VM_IMAGE_OUTDATED: &str = "vm_image_outdated";

impl Lifecycle {
    /// Carries out `input` on the agent's desktop, but only after re-checking the Policy Guard's
    /// decision: it must be an unexpired ALLOW for exactly this action, not executed before, and
    /// the user must not hold the input lock. A decision that already executed is not run again:
    /// the call answers `Outcome::Replayed` with the recorded summary and touches no VM.
    /// Otherwise the VM is placed from the agent's settings and woken if needed, before the
    /// input lock is read and the decision claimed: a VM not RUNNING within `claim_timeout`
    /// answers `UNAVAILABLE` (`vm_not_ready`) and leaves the decision unused and unaudited. The
    /// decision's age is judged when the call arrives, so a slow wake never expires it. A
    /// refusal executes nothing and is audited. A failure while preparing the desktop, before
    /// the input is sent, releases the claim, so the same request may retry; a VM that is not
    /// running (`vm_not_running`), and every failure of sending the input, consumes the
    /// decision. The end of an execution is recorded durably: when it cannot be, the call
    /// answers `INTERNAL` (`audit_not_recorded`) instead of success. A control-free input (see
    /// [`is_control_free`]) ignores the input lock and leaves it exactly as it was; during a hold
    /// it also leaves the VM as it is ([`Self::running_as_is`]), so it never wakes, renews or
    /// resets the machine the user is working on, and answers `vm_not_running` when it is not up.
    /// An `exec_root` while the agent's `root_enabled` is off answers `FAILED_PRECONDITION`
    /// (`root_not_enabled`) before any wake or claim, leaving the decision unused and unaudited.
    /// A keep-awake time outside the deployment's limits answers `INVALID_ARGUMENT`
    /// (`keep_awake_minutes_out_of_range`) the same way, and so do the minutes of a `run_job`
    /// above the deployment's maximum (`run_job_minutes_out_of_range`).
    /// Once the VM is RUNNING, the action also waits for its package check and automatic
    /// reinstall after a bring-up ([`Self::wait_packages`]), within the same `claim_timeout`
    /// from arrival; a wait that runs out proceeds. A control-free input during a hold does not.
    /// A home input (see [`is_home_file`]) needs no desktop: a home read runs during a hold as a
    /// control-free input does, and a home write, edit or delete is refused like any other input.
    /// A home input, a `run_job` or an `exec` with options on a VM off the target image answers
    /// `FAILED_PRECONDITION` (`vm_image_outdated`) before the claim, leaving the decision unused
    /// and unaudited.
    pub async fn execute_action(
        self: &Arc<Self>,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<Outcome, Status> {
        let deadline = self.claim_deadline();
        let actions = self
            .actions
            .clone()
            .ok_or_else(|| Status::unavailable("actions_unavailable"))?;
        if let Some(summary) = actions.executed(req).await? {
            return Ok(Outcome::Replayed(summary));
        }
        self.refuse_keep_awake_out_of_range(req, input)?;
        self.refuse_run_job_out_of_range(input)?;
        self.refuse_wake_out_of_range(input)?;
        let place = self.place(&req.user_id, &req.agent_id).await?;
        refuse_root_unless_enabled(input, &place.settings)?;
        if !self.control_free_during_hold(req, input).await?
            && !self.wake_skips_vm(&place.key, input).await?
        {
            let vm = self.wait_running(&place.key).await?;
            self.wait_packages(&vm.id, deadline).await;
        }
        self.refuse_off_target(&place.key, input).await?;
        let held = self.held(req, input).await?;
        let this = Arc::clone(self);
        let (req, input) = (req.clone(), input.clone());
        tokio::spawn(async move {
            this.claim_and_perform(actions.as_ref(), &req, held, &place.key, &input)
                .await
        })
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "action task failed");
            Status::internal("action_failed")
        })?
    }

    /// Claims the decision of `req`, then carries `input` out and records
    /// how that ended: a preparation failure other than `vm_not_running` releases the claim,
    /// any other end is finished durably. Runs on its own task: once claimed, a decision always
    /// gets its audit. A call of a decision this instance is still carrying out joins that run
    /// ([`execute_once`]) and answers its output as [`Outcome::Joined`].
    async fn claim_and_perform(
        &self,
        actions: &dyn ActionStore,
        req: &ActionRequest,
        held: bool,
        key: &VmKey,
        input: &Input,
    ) -> Result<Outcome, Status> {
        let now = self.clock.now_secs();
        execute_once(&self.in_flight, actions, req, held, now, |claim_id| {
            self.perform(actions, req, key, input, claim_id)
        })
        .await
    }

    /// Carries `input` out under the claim `claim_id` and records how that ended.
    async fn perform(
        &self,
        actions: &dyn ActionStore,
        req: &ActionRequest,
        key: &VmKey,
        input: &Input,
        claim_id: String,
    ) -> Result<AgentOutput, Status> {
        let started = std::time::Instant::now();
        let done = match self.prepare_unless_wake(req, key, input).await {
            Ok(Some((vm, display))) => {
                if let Err(e) = self.taint_before_root(&vm, input).await {
                    release_claim(actions, req, &claim_id, self.clock.now_secs()).await;
                    return Err(e);
                }
                let sent = self.send(&vm, display, req, input).await;
                self.taint_after_root(&vm, input, sent).await
            }
            Ok(None) => self.perform_wake(req, key, input).await,
            Err(e) if e.message() != VM_NOT_RUNNING => {
                release_claim(actions, req, &claim_id, self.clock.now_secs()).await;
                return Err(e);
            }
            Err(e) => Err(e),
        };
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let summary = summarize(req, input, &done, duration_ms).to_json();
        let audit = finish_durably(
            actions,
            req,
            &claim_id,
            done.is_ok(),
            done.as_ref().ok(),
            &summary,
            self.clock.now_secs(),
        )
        .await;
        tracing::debug!(%summary, "action summarized");
        let output = done?;
        audit?;
        self.record_packages(req, input, &output).await;
        if output.result.len() > MAX_RESULT_BYTES {
            return Err(Status::resource_exhausted("result_too_large"));
        }
        Ok(output)
    }

    /// Before an `exec_root` is sent, records on the VM row that root ran there
    /// (`computer.vm.root_tainted`, #900): the Guard then injects no agent-scoped secret on a
    /// shared VM until the VM cold-boots on a fresh system disk. Fails closed: when the taint
    /// cannot be written the input is not sent and the answer is `UNAVAILABLE`
    /// (`root_taint_not_recorded`), with the claim released. Any other input passes.
    async fn taint_before_root(&self, vm: &VmRow, input: &Input) -> Result<(), Status> {
        if input.kind != EXEC_ROOT_KIND {
            return Ok(());
        }
        self.store.mark_root_tainted(vm).await.map_err(|e| {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not recorded");
            Status::unavailable(ROOT_TAINT_NOT_RECORDED)
        })
    }

    /// After an `exec_root` was sent, records the taint again (#924). A Reset that claimed the
    /// VM between [`Self::taint_before_root`] and the send can cold-boot on a fresh disk and
    /// clear the taint; the root command then ran in that new guest, so the write before the
    /// send does not cover it. Writing again once the send returned, success or error, leaves
    /// the VM tainted whatever the Reset did. `sent` is returned unchanged: the command may have
    /// run, so refusing now would only invite a retry that runs root again. A write that fails
    /// here is logged at error level (the first write already succeeded, so only the race and a
    /// store fault together leave the VM untainted). Any other input passes.
    async fn taint_after_root(
        &self,
        vm: &VmRow,
        input: &Input,
        sent: Result<AgentOutput, Status>,
    ) -> Result<AgentOutput, Status> {
        if let Err(e) = self.taint_before_root(vm, input).await {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not re-recorded after send");
        }
        sent
    }

    /// Confirms the VM at `key` is running (the claim came after `wait_running`) and brings up
    /// the agent's desktop; returns the VM and the desktop's display. A control-free or home input
    /// starts no desktop, so it works with a broken one, and pushes no lock; it sends
    /// [`CONTROL_FREE_DISPLAY`]. A `start_program` is recorded last, so that only the send follows
    /// the record; a `run_job` is recorded the same way, but never counted as a restart. The hold is read again here because `wait_running` may have taken minutes.
    pub(super) async fn prepare(
        &self,
        req: &ActionRequest,
        key: &VmKey,
        input: &Input,
    ) -> Result<(VmRow, i32), Status> {
        let vm = if self.control_free_during_hold(req, input).await? {
            self.running_as_is(key).await?
        } else {
            self.ensure_running(key).await?
        };
        if vm.state != VmState::Running {
            return Err(Status::failed_precondition(VM_NOT_RUNNING));
        }
        let display = if needs_no_desktop(input.kind) {
            CONTROL_FREE_DISPLAY
        } else {
            self.ensure_desktop(key, &req.agent_id).await?.0.display
        };
        self.store.touch(&vm, self.clock.now_secs()).await?;
        if matches!(input.kind, START_PROGRAM_KIND | RUN_JOB_KIND) {
            self.track_program_start(&vm, &req.agent_id).await?;
        }
        if input.kind == START_PROGRAM_KIND {
            self.count_continuation_restart(&vm, req, input).await;
        }
        Ok((vm, display))
    }

    /// Counts a `start_program` whose decision the Policy Guard wrote as an agent's own restart
    /// in a continuation ([`REASON_RESTART_CONTINUATION`]) against the program's restart cap, as
    /// a replay does. The reason is read from the stored decision, never from `req`. Counts
    /// nothing when no row of the program exists yet, or when the reason is unreadable.
    async fn count_continuation_restart(&self, vm: &VmRow, req: &ActionRequest, input: &Input) {
        let Some(name) = input.args.first() else {
            return;
        };
        if !self.is_restart_continuation(vm, req).await {
            return;
        }
        let bumped = self
            .vm_programs
            .bump_restart(vm, &req.agent_id, name, self.clock.now_secs());
        match bumped.await {
            Ok(allowed) => {
                tracing::info!(allowed, program = %name, "continuation restart counted");
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "continuation restart not counted");
            }
        }
    }

    /// Whether the stored decision of `req` carries [`REASON_RESTART_CONTINUATION`]; an
    /// unreadable decision is not one.
    async fn is_restart_continuation(&self, vm: &VmRow, req: &ActionRequest) -> bool {
        let Some(actions) = self.actions.as_ref() else {
            return false;
        };
        match actions.decision_reason(req).await {
            Ok(reason) => reason.as_deref() == Some(REASON_RESTART_CONTINUATION),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "decision reason unreadable");
                false
            }
        }
    }

    /// Whether the user's hold refuses `input`: it holds the agent's input lock and `input` is
    /// neither control-free nor a home read.
    async fn held(&self, req: &ActionRequest, input: &Input) -> Result<bool, Status> {
        if skips_hold(input.kind) {
            return Ok(false);
        }
        let control = self.control.get(&req.user_id, &req.agent_id).await?;
        Ok(control.state.blocks_agent())
    }

    /// Refuses a home input, a `run_job` or an `exec` with options ([`needs_current_image`]) with
    /// `vm_image_outdated` when the VM at `key` is off the target image. No VM yet passes: the
    /// action then answers as it would without this check.
    async fn refuse_off_target(&self, key: &VmKey, input: &Input) -> Result<(), Status> {
        if !needs_current_image(input.kind, &input.args) {
            return Ok(());
        }
        let Some(vm) = self.store.get(key).await? else {
            return Ok(());
        };
        if self.off_target(&vm).await {
            return Err(Status::failed_precondition(VM_IMAGE_OUTDATED));
        }
        Ok(())
    }

    /// Whether `input` runs during a hold (control-free or a home read) and the user holds the
    /// agent's input lock.
    async fn control_free_during_hold(
        &self,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<bool, Status> {
        if !skips_hold(input.kind) {
            return Ok(false);
        }
        let control = self.control.get(&req.user_id, &req.agent_id).await?;
        Ok(control.state.blocks_agent())
    }

    /// The VM at `key` exactly as it is, for a control-free input during a hold: unlike
    /// [`Self::ensure_running`] it never renews or resets a RUNNING VM, because that would kill
    /// the desktop under the user for a list or a log. A guest whose identity has expired is
    /// used all the same; the daemon call then fails and that error is the answer. Not RUNNING
    /// answers `vm_not_running`; a live driver call on it answers `vm_busy`, which stays free to
    /// retry.
    pub(super) async fn running_as_is(&self, key: &VmKey) -> Result<VmRow, Status> {
        let vm = self.store.get(key).await?;
        let vm = vm.filter(|vm| vm.state == VmState::Running);
        let vm = vm.ok_or_else(|| Status::failed_precondition(VM_NOT_RUNNING))?;
        if vm.pending.is_some() {
            return Err(vm_busy());
        }
        Ok(vm)
    }

    /// Forwards `input` to the daemon of a prepared desktop, with `req`'s action token and the
    /// Action Hash inputs the daemon checks it against, then settles what the answer means for
    /// the agent's program record and keep-awake times.
    async fn send(
        &self,
        vm: &VmRow,
        display: i32,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<AgentOutput, Status> {
        let input = AgentInput {
            agent_id: req.agent_id.clone(),
            display,
            kind: input.kind.to_string(),
            args: input.args.clone(),
            execution_token: req.execution_token.clone(),
            tool_ref: req.tool_ref.clone(),
            arguments: req.arguments.clone(),
            destination: req.destination.clone(),
            credential_handle: req.credential_handle.clone(),
        };
        let sent = self.desktops.agent_input(&vm.spec(), &input).await;
        self.settle_program_input(vm, req, &input, &sent).await;
        let sent = self.settle_keep_awake(vm, req, &input, sent).await;
        sent.map_err(|e| match e {
            InputError::HeldByUser => Status::failed_precondition("control_held_by_user"),
            InputError::Rejected => Status::invalid_argument("input_rejected"),
            InputError::TokenRefused => Status::failed_precondition("vm_token_refused"),
            InputError::DisplayMismatch => Status::failed_precondition("vm_display_mismatch"),
            InputError::Failed(e) | InputError::Driver(e) => driver_status(&e),
        })
    }
}

/// Whether an input of `kind` runs while the user holds the lock: control-free or a home read.
fn skips_hold(kind: &str) -> bool {
    is_control_free(kind) || is_home_read(kind)
}

/// Whether an input of `kind` needs neither the desktop nor a display: control-free, a home
/// input or a `read_page`.
fn needs_no_desktop(kind: &str) -> bool {
    is_control_free(kind) || is_home_file(kind) || kind == READ_PAGE_KIND
}

/// Refuses an `exec_root` unless `settings` enable root.
fn refuse_root_unless_enabled(input: &Input, settings: &Settings) -> Result<(), Status> {
    if input.kind == EXEC_ROOT_KIND && !settings.root_enabled {
        return Err(Status::failed_precondition(ROOT_NOT_ENABLED));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exec_root_is_refused_unless_root_is_enabled() {
        let input = |kind| Input { kind, args: vec![] };
        let off = Settings::DEFAULT;
        let refused = refuse_root_unless_enabled(&input(EXEC_ROOT_KIND), &off).unwrap_err();
        assert_eq!(refused.code(), tonic::Code::FailedPrecondition);
        assert_eq!(refused.message(), ROOT_NOT_ENABLED);
        assert!(refuse_root_unless_enabled(&input(EXEC_KIND), &off).is_ok());
        let on = Settings {
            root_enabled: true,
            ..Settings::DEFAULT
        };
        assert!(refuse_root_unless_enabled(&input(EXEC_ROOT_KIND), &on).is_ok());
    }

    #[test]
    fn read_page_needs_no_desktop_but_a_desktop_action_does() {
        assert!(needs_no_desktop(READ_PAGE_KIND));
        assert!(!needs_no_desktop("click"));
        assert!(!skips_hold(READ_PAGE_KIND));
    }
}
