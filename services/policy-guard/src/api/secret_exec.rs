//! `computer@1:exec` with `with_secret` on the proposal path (#45 path 2). The Guard reads the
//! secret and the agent's computer itself, checks the call before the judge sees it, and opens the
//! secret window of the exec only when every stage allowed the command. The window's VM comes from
//! the Computer Runtime's rows ([`crate::store::Store::agent_vm`]), never from the arguments, and
//! its exec id is the request id, which the worker closes at the command's end.
//!
//! Order in [`Call::decide`](super::propose::Call): the agent's grant, then this gate (hard
//! checks, no window yet), then the judge and the other stages, and only on ALLOW the window. A
//! BLOCK or an ASK opens nothing. Fails closed: every store error fails the proposal
//! (`store_unavailable`), and no ALLOW of a command that names a secret leaves without its window.

use guard_proto::guard::v1::ActionKind;
use serde_json::json;
use tonic::Status;

use super::convert::{new_ulid, store_err};
use super::decide::{Evaluated, Facts};
use super::propose::Call;
use super::routine_grant_gate::Origin;
use super::secret_send::ask_instead;
use crate::eval::secrets_exec::{self as exec, Need, WithSecret};
use crate::eval::secrets_send;
use crate::eval::{Decision, Outcome};
use crate::store::NewWindow;

/// The event type recorded when a window opens for a command of a routine's run (#198): who (the
/// event's agent and task), which routine, which secret and host, and the action hash of the
/// command. It is appended after the window opened and before the ALLOW is returned; when it
/// cannot be appended the window is closed again and the proposal fails.
const EVENT_UNATTENDED_WINDOW: &str = "policy.secret_unattended_window";

/// What an owner-allowed unattended use records: the routine the task runs for and the secret's host.
pub(super) struct UnattendedUse {
    routine_id: String,
    host: String,
}

/// The window an exec will get if every stage allows it.
pub(super) struct PendingWindow {
    secret: String,
    vm_id: String,
    ttl_secs: u32,
    /// Set when the task belongs to a routine and the owner allowed this secret there (#198).
    unattended: Option<UnattendedUse>,
}

/// What the gate found about a call's `with_secret`.
pub(super) enum ExecSecret {
    /// The call names no secret, or is not one this gate looks at (or the grant does not cover it:
    /// the grant stage refuses it, and [`Call::open_exec_window`] never lets such an ALLOW out).
    Skip,
    /// A BLOCK; nothing is opened.
    Block(Decision),
    /// Open this window if, and only if, the decision is ALLOW.
    Window(PendingWindow),
    /// The secret asks each time and this command is not approved yet: its ALLOW (or any other ASK)
    /// becomes the one ASK of [`ask_instead`], and nothing is opened. Once the user approves, the
    /// resume decides again with the approval and plans a [`ExecSecret::Window`].
    AskWindow,
}

impl Call<'_> {
    /// The `with_secret` of this call as a secret name, when it is a computer command that carries
    /// a well-formed one. Used to record the name (never a value) in the decision event.
    pub(super) fn with_secret_name(&self) -> Option<String> {
        if self.req.kind != ActionKind::ToolCall as i32 || !exec::is_exec(&self.req.tool_ref) {
            return None;
        }
        match exec::with_secret(&self.args) {
            WithSecret::Name(name) => Some(name),
            WithSecret::Absent | WithSecret::Invalid => None,
        }
    }

    /// The hard checks of a command that names a secret, before the judge; see the module docs.
    ///
    /// # Errors
    /// A store read failed.
    pub(super) async fn exec_secret_gate(
        &self,
        facts: &Facts,
        approved: bool,
    ) -> Result<ExecSecret, Status> {
        let is_command = self.req.kind == ActionKind::ToolCall as i32
            && (exec::is_exec(&self.req.tool_ref)
                || exec::is_unsupported_command(&self.req.tool_ref));
        if !is_command || matches!(exec::with_secret(&self.args), WithSecret::Absent) {
            return Ok(ExecSecret::Skip);
        }
        // A call the grant refuses anyway must not learn whether a secret exists.
        if !secrets_send::grant_allows(facts.grant.as_ref(), &self.req.tool_ref) {
            return Ok(ExecSecret::Skip);
        }
        if exec::is_unsupported_command(&self.req.tool_ref) {
            return Ok(ExecSecret::Block(exec::not_supported()));
        }
        let WithSecret::Name(secret) = exec::with_secret(&self.args) else {
            return Ok(ExecSecret::Block(exec::invalid()));
        };
        if self.sub.is_some() {
            return Ok(ExecSecret::Block(exec::sub_agent()));
        }
        // The lineage first, and a lineage that cannot be read refuses at once (#198). A routine's
        // task goes on to the secret checks below, where it needs the owner's `allow_unattended`.
        let routine = match self.routine_of_task().await.map_err(|e| store_err(&e))? {
            Origin::NoRoutine => None,
            Origin::Unresolved => return Ok(ExecSecret::Block(exec::routine())),
            Origin::Routine(routine_id) => Some(routine_id),
        };
        let Some(ttl_secs) = exec::window_ttl(&self.args) else {
            return Ok(ExecSecret::Block(exec::invalid()));
        };
        let (user, agent) = (&self.tp.user_id, &self.req.agent_id);
        // A window of a secret detached from, or revoked for, this agent ends for good now, also
        // when this very command is blocked for that reason (L1).
        let ended = self
            .d
            .store
            .close_detached_secret_windows(user, agent)
            .await;
        ended.map_err(|e| store_err(&e))?;
        let found = self.d.store.user_secret(user, &secret).await;
        let found = found.map_err(|e| store_err(&e))?;
        // A routine's task needs the owner's allow_unattended on this very secret (#198). Judged on
        // the row the plain checks below read, and the window opens only for that flag (OPEN_SQL).
        let unattended = match routine {
            None => None,
            Some(_) if !exec::unattended_allowed(agent, found.as_ref()) => {
                return Ok(ExecSecret::Block(exec::routine()));
            }
            Some(routine_id) => Some(UnattendedUse {
                routine_id,
                host: found.as_ref().map_or_else(String::new, |f| f.host.clone()),
            }),
        };
        let need = match exec::check_secret(agent, found.as_ref()) {
            Ok(need) => need,
            Err(blocked) => return Ok(ExecSecret::Block(blocked)),
        };
        // The VM is the Guard's own lookup, never an argument of the call.
        let vm = self.d.store.agent_vm(user, agent).await;
        let Some(vm_id) = vm.map_err(|e| store_err(&e))? else {
            return Ok(ExecSecret::Block(exec::no_computer()));
        };
        if need == Need::Approval {
            // "Ask me each time": the user approves this very command, and no run nobody attends
            // can ask (approved or not: nobody could have answered).
            if self.req.unattended || self.tp.unattended() {
                return Ok(ExecSecret::Block(secrets_send::ask_each_time(true)));
            }
            if !approved {
                return Ok(ExecSecret::AskWindow);
            }
        }
        Ok(ExecSecret::Window(PendingWindow {
            secret,
            vm_id,
            ttl_secs,
            unattended,
        }))
    }

    /// Opens the window `plan` asks for when `ev` is an ALLOW, and turns the ALLOW into a BLOCK when
    /// the window cannot be opened. Anything but an ALLOW passes through and opens nothing. An ALLOW
    /// of a command that names a secret but was not planned (`Skip`) is refused too, so no such
    /// command is allowed without its window.
    ///
    /// # Errors
    /// The window could not be written or read: the proposal fails, it is never allowed.
    pub(super) async fn open_exec_window(
        &self,
        ev: Evaluated,
        plan: ExecSecret,
    ) -> Result<Evaluated, Status> {
        if matches!(plan, ExecSecret::AskWindow) {
            return Ok(ask_instead(ev));
        }
        if ev.decision.outcome != Outcome::Allow {
            return Ok(ev);
        }
        let pending = match plan {
            ExecSecret::Skip => return Ok(self.unplanned_allow(ev)),
            ExecSecret::Block(blocked) => {
                return Ok(Evaluated {
                    decision: blocked,
                    ..ev
                })
            }
            ExecSecret::Window(pending) => pending,
            // Handled above; an ALLOW never leaves with this plan.
            ExecSecret::AskWindow => return Ok(ask_instead(ev)),
        };
        let window = NewWindow {
            user_id: &self.tp.user_id,
            agent_id: &self.req.agent_id,
            secret: &pending.secret,
            vm_id: &pending.vm_id,
            task_id: &self.req.task_id,
            exec_id: &self.req.request_id,
            ttl_secs: pending.ttl_secs,
            unattended: pending.unattended.is_some(),
        };
        let opened = self.d.store.open_secret_window(&window).await;
        let opened = opened.map_err(|e| store_err(&e))?;
        let Some(blocked) = exec::refused(opened) else {
            self.audit_unattended_window(&pending).await?;
            return Ok(ev);
        };
        // The window this very exec opened earlier (a replay, or the other half of a race on the
        // same request id) is the one this ALLOW needs: it stands.
        if blocked.reason == exec::REASON_BUSY {
            let own = self.d.store.exec_has_open_window(&window).await;
            if own.map_err(|e| store_err(&e))? {
                // A replay is allowed only with its audit event: the first append may have failed.
                self.audit_unattended_window(&pending).await?;
                return Ok(ev);
            }
        }
        Ok(Evaluated {
            decision: blocked,
            ..ev
        })
    }

    /// Records that a window opened for a command of a routine's run, when it did (#198). Fails
    /// closed: when the event cannot be appended the window is closed again and the proposal fails,
    /// so no unattended use of a secret goes without its audit event. A replay of the same request
    /// appends a second event; the request id ties them to one command.
    async fn audit_unattended_window(&self, pending: &PendingWindow) -> Result<(), Status> {
        let Some(window_use) = &pending.unattended else {
            return Ok(());
        };
        let payload = json!({
            "request_id": self.req.request_id, "tool_ref": self.req.tool_ref,
            "secret": pending.secret, "host": window_use.host, "routine_id": window_use.routine_id,
            "action_hash": hex::encode(self.hash),
        });
        let (user, agent, task) = (&self.tp.user_id, &self.req.agent_id, &self.req.task_id);
        let id = new_ulid();
        let appended = self
            .d
            .store
            .append_task_event((&id, user, agent, task), EVENT_UNATTENDED_WINDOW, &payload)
            .await;
        if let Err(e) = appended {
            self.close_unrecorded_exec_window().await;
            return Err(store_err(&e));
        }
        Ok(())
    }

    /// Ends the window of this exec when its ALLOW could not be recorded: nobody was told "allowed",
    /// so nothing may stay open for it. Best effort, and a retry of the request then finds the exec
    /// ended and is blocked; the worker proposes the command again under a new request id. A failed
    /// close is logged; the window still ends at its TTL (at most ten minutes).
    pub(super) async fn close_unrecorded_exec_window(&self) {
        if self.with_secret_name().is_none() {
            return;
        }
        let (user, agent) = (&self.tp.user_id, &self.req.agent_id);
        let closed = self
            .d
            .store
            .close_secret_windows(user, agent, &self.req.task_id, &self.req.request_id)
            .await;
        if let Err(e) = closed {
            tracing::warn!(error = %e, task_id = %self.req.task_id, "exec window close failed");
        }
    }

    /// An ALLOW the gate did not plan: harmless unless the command names a secret.
    fn unplanned_allow(&self, ev: Evaluated) -> Evaluated {
        let names_secret = self.req.kind == ActionKind::ToolCall as i32
            && (exec::is_exec(&self.req.tool_ref)
                || exec::is_unsupported_command(&self.req.tool_ref))
            && !matches!(exec::with_secret(&self.args), WithSecret::Absent);
        if names_secret {
            return Evaluated {
                decision: exec::invalid(),
                ..ev
            };
        }
        ev
    }
}
