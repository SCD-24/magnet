//! Carrying out one authorized action on an agent's VM.

use std::sync::Arc;

use call_shape::{exit_error_class, shape_of_command};
use serde_json::Value;
use token_verify::input::is_control_free;
use tonic::Status;

use crate::desktop::{AgentInput, AgentOutput, InputError};
use crate::execute::{
    execute_once, finish_durably, release_claim, ActionRequest, ActionStore, Input, Outcome,
    MAX_RESULT_BYTES,
};
use crate::files::{named_shape, OutcomeSummary};
use crate::machine::VmState;
use crate::settings::Settings;
use crate::store::{VmKey, VmRow};

use super::programs::START_PROGRAM_KIND;
use super::{driver_status, vm_busy, Lifecycle};

/// Error of an action whose VM is not running after preparation; it consumes the decision.
const VM_NOT_RUNNING: &str = "vm_not_running";
/// Display sent with a control-free input: it has no desktop, and the daemon ignores this.
const CONTROL_FREE_DISPLAY: i32 = 0;
/// Kind of an action that runs a shell command as the agent's user.
const EXEC_KIND: &str = "exec";
/// Kind of an action that runs a shell command as root; only when the agent's settings allow it.
const EXEC_ROOT_KIND: &str = "exec_root";
/// Error of an `exec_root` while the agent's `root_enabled` is off; it consumes nothing.
const ROOT_NOT_ENABLED: &str = "root_not_enabled";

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
    /// (`keep_awake_minutes_out_of_range`) the same way.
    /// Once the VM is RUNNING, the action also waits for its package check and automatic
    /// reinstall after a bring-up ([`Self::wait_packages`]), within the same `claim_timeout`
    /// from arrival; a wait that runs out proceeds. A control-free input during a hold does not.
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
        self.refuse_wake_out_of_range(input)?;
        let place = self.place(&req.user_id, &req.agent_id).await?;
        refuse_root_unless_enabled(input, &place.settings)?;
        if !self.control_free_during_hold(req, input).await?
            && !self.wake_skips_vm(&place.key, input).await?
        {
            let vm = self.wait_running(&place.key).await?;
            self.wait_packages(&vm.id, deadline).await;
        }
        let held = !is_control_free(input.kind)
            && self
                .control
                .get(&req.user_id, &req.agent_id)
                .await?
                .state
                .blocks_agent();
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
            Ok(Some((vm, display))) => self.send(&vm, display, req, input).await,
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

    /// Confirms the VM at `key` is running (the claim came after `wait_running`) and brings up
    /// the agent's desktop; returns the VM and the desktop's display. A control-free input starts
    /// no desktop, so it works with a broken one, and pushes no lock; it sends
    /// [`CONTROL_FREE_DISPLAY`]. A `start_program` is recorded last, so that only the send follows
    /// the record. The hold is read again here because `wait_running` may have taken minutes.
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
        let display = if is_control_free(input.kind) {
            CONTROL_FREE_DISPLAY
        } else {
            self.ensure_desktop(key, &req.agent_id).await?.0.display
        };
        self.store.touch(&vm, self.clock.now_secs()).await?;
        if input.kind == START_PROGRAM_KIND {
            self.track_program_start(&vm, &req.agent_id).await?;
        }
        Ok((vm, display))
    }

    /// Whether `input` is control-free and the user holds the agent's input lock.
    async fn control_free_during_hold(
        &self,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<bool, Status> {
        if !is_control_free(input.kind) {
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

/// Refuses an `exec_root` unless `settings` enable root.
fn refuse_root_unless_enabled(input: &Input, settings: &Settings) -> Result<(), Status> {
    if input.kind == EXEC_ROOT_KIND && !settings.root_enabled {
        return Err(Status::failed_precondition(ROOT_NOT_ENABLED));
    }
    Ok(())
}

/// Whether `kind` runs a shell command (`exec` or `exec_root`).
fn runs_command(kind: &str) -> bool {
    kind == EXEC_KIND || kind == EXEC_ROOT_KIND
}

/// Value-free summary of an executed action. An `exec` or `exec_root` is shaped from its command (flag and
/// variable names only) and classed by the daemon's `exit_code` (absent: `timed_out`); any other
/// kind is `{tool: kind, names: [kind]}`. A failed call is classed `rpc:<code>`. Infallible.
pub(crate) fn summarize(
    req: &ActionRequest,
    input: &Input,
    done: &Result<AgentOutput, Status>,
    duration_ms: u64,
) -> OutcomeSummary {
    let call_shape = if runs_command(input.kind) {
        let args: Value = serde_json::from_slice(&req.arguments).unwrap_or(Value::Null);
        shape_of_command(args.get("command").and_then(Value::as_str).unwrap_or(""))
    } else {
        named_shape(input.kind, input.kind)
    };
    let error_class = match done {
        Err(status) => Some(format!("rpc:{:?}", status.code())),
        Ok(output) if runs_command(input.kind) => {
            let result: Value = serde_json::from_slice(&output.result).unwrap_or(Value::Null);
            let code = result["exit_code"]
                .as_i64()
                .and_then(|c| i32::try_from(c).ok());
            (code != Some(0)).then(|| exit_error_class(code))
        }
        Ok(_) => None,
    };
    OutcomeSummary {
        call_shape,
        status: if error_class.is_some() { "error" } else { "ok" },
        error_class,
        duration_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(command: &str) -> ActionRequest {
        ActionRequest {
            decision_id: String::new(),
            request_id: String::new(),
            task_id: String::new(),
            user_id: String::new(),
            agent_id: String::new(),
            tool_ref: String::new(),
            action_hash: [0; 32],
            token_expired: false,
            execution_token: String::new(),
            arguments: serde_json::to_vec(&serde_json::json!({ "command": command })).unwrap(),
            destination: String::new(),
            credential_handle: String::new(),
        }
    }

    fn exec_out(json: &str) -> AgentOutput {
        AgentOutput {
            result: json.as_bytes().to_vec(),
            content_type: "application/json".to_string(),
            ..Default::default()
        }
    }

    fn exec(command: &str, out: AgentOutput) -> OutcomeSummary {
        exec_as(EXEC_KIND, command, out)
    }

    fn exec_as(kind: &'static str, command: &str, out: AgentOutput) -> OutcomeSummary {
        let input = Input {
            kind,
            args: vec![command.to_string()],
        };
        summarize(&request(command), &input, &Ok(out), 7)
    }

    #[test]
    fn exec_root_is_summarized_like_exec_without_command_values() {
        let cmd = "dnf install --assumeyes secret-pkg";
        let out = r#"{"exit_code":1,"stdout":"","stderr":""}"#;
        let s = exec_as(EXEC_ROOT_KIND, cmd, exec_out(out));
        assert_eq!(s, exec(cmd, exec_out(out)));
        assert_eq!(s.error_class.as_deref(), Some("exit:1"));
        assert!(!s.to_json().to_string().contains("secret-pkg"));
    }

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
    fn exec_exit_128_is_classed_and_command_values_are_absent() {
        let cmd = "git push --force https://user:hunter2@host/repo.git";
        let s = exec(
            cmd,
            exec_out(r#"{"exit_code":128,"stdout":"","stderr":""}"#),
        );
        assert_eq!(s.status, "error");
        assert_eq!(s.error_class.as_deref(), Some("exit:128"));
        assert_eq!(s.duration_ms, 7);
        assert_eq!(s.call_shape.program, "git");
        let text = s.to_json().to_string();
        assert!(!text.contains("hunter2") && !text.contains("host/repo"));
    }

    #[test]
    fn exec_without_exit_code_is_timed_out() {
        let s = exec("sleep 99", exec_out(r#"{"stdout":""}"#));
        assert_eq!(s.status, "error");
        assert_eq!(s.error_class.as_deref(), Some("timed_out"));
    }

    #[test]
    fn exec_exit_zero_is_ok() {
        let s = exec("ls -la", exec_out(r#"{"exit_code":0}"#));
        assert_eq!((s.status, s.error_class), ("ok", None));
    }

    #[test]
    fn other_kinds_are_shaped_by_kind() {
        let input = Input {
            kind: "click",
            args: vec![],
        };
        let ok = summarize(&request(""), &input, &Ok(exec_out("{}")), 1);
        assert_eq!(ok.call_shape, named_shape("click", "click"));
        assert_eq!(ok.status, "ok");
        let failed = summarize(&request(""), &input, &Err(Status::internal("x")), 1);
        assert_eq!(failed.status, "error");
        assert_eq!(failed.error_class.as_deref(), Some("rpc:Internal"));
    }
}
