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

const REASON_RESTART_CONTINUATION: &str = "restart_continuation";
const VM_NOT_RUNNING: &str = "vm_not_running";
const CONTROL_FREE_DISPLAY: i32 = 0;
pub(super) const EXEC_KIND: &str = "exec";
pub(super) const EXEC_ROOT_KIND: &str = "exec_root";
const READ_PAGE_KIND: &str = "read_page";
const ROOT_NOT_ENABLED: &str = "root_not_enabled";
const ROOT_TAINT_NOT_RECORDED: &str = "root_taint_not_recorded";
const VM_IMAGE_OUTDATED: &str = "vm_image_outdated";

impl Lifecycle {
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

    async fn taint_before_root(&self, vm: &VmRow, input: &Input) -> Result<(), Status> {
        if input.kind != EXEC_ROOT_KIND {
            return Ok(());
        }
        self.store.mark_root_tainted(vm).await.map_err(|e| {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not recorded");
            Status::unavailable(ROOT_TAINT_NOT_RECORDED)
        })
    }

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

    async fn held(&self, req: &ActionRequest, input: &Input) -> Result<bool, Status> {
        if skips_hold(input.kind) {
            return Ok(false);
        }
        let control = self.control.get(&req.user_id, &req.agent_id).await?;
        Ok(control.state.blocks_agent())
    }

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

    pub(super) async fn running_as_is(&self, key: &VmKey) -> Result<VmRow, Status> {
        let vm = self.store.get(key).await?;
        let vm = vm.filter(|vm| vm.state == VmState::Running);
        let vm = vm.ok_or_else(|| Status::failed_precondition(VM_NOT_RUNNING))?;
        if vm.pending.is_some() {
            return Err(vm_busy());
        }
        Ok(vm)
    }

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

fn skips_hold(kind: &str) -> bool {
    is_control_free(kind) || is_home_read(kind)
}

fn needs_no_desktop(kind: &str) -> bool {
    is_control_free(kind) || is_home_file(kind) || kind == READ_PAGE_KIND
}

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
