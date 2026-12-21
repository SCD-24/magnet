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

const EVENT_UNATTENDED_WINDOW: &str = "policy.secret_unattended_window";

pub(super) struct UnattendedUse {
    routine_id: String,
    secret_id: String,
    host: String,
}

pub(super) struct PendingWindow {
    secret: String,
    vm_id: String,
    ttl_secs: u32,
    unattended: Option<UnattendedUse>,
}

pub(super) enum ExecSecret {
    Skip,
    Block(Decision),
    Window(PendingWindow),
    AskWindow,
}

impl Call<'_> {
    pub(super) fn with_secret_name(&self) -> Option<String> {
        if self.req.kind != ActionKind::ToolCall as i32 || !exec::is_exec(&self.req.tool_ref) {
            return None;
        }
        match exec::with_secret(&self.args) {
            WithSecret::Name(name) => Some(name),
            WithSecret::Absent | WithSecret::Invalid => None,
        }
    }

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
        let routine = match self.routine_of_task().await.map_err(|e| store_err(&e))? {
            Origin::NoRoutine => None,
            Origin::Unresolved => return Ok(ExecSecret::Block(exec::routine())),
            Origin::Routine(routine_id) => Some(routine_id),
        };
        let Some(ttl_secs) = exec::window_ttl(&self.args) else {
            return Ok(ExecSecret::Block(exec::invalid()));
        };
        let (user, agent) = (&self.tp.user_id, &self.req.agent_id);
        let ended = self
            .d
            .store
            .close_detached_secret_windows(user, agent)
            .await;
        ended.map_err(|e| store_err(&e))?;
        let found = self.d.store.user_secret(user, &secret).await;
        let found = found.map_err(|e| store_err(&e))?;
        let unattended = match routine {
            None => None,
            Some(_) if !exec::unattended_allowed(agent, found.as_ref()) => {
                return Ok(ExecSecret::Block(exec::routine()));
            }
            Some(routine_id) => {
                let Some(f) = found.as_ref() else {
                    return Ok(ExecSecret::Block(exec::routine()));
                };
                Some(UnattendedUse {
                    routine_id,
                    secret_id: f.id.clone(),
                    host: f.host.clone(),
                })
            }
        };
        let need = match exec::check_secret(agent, found.as_ref()) {
            Ok(need) => need,
            Err(blocked) => return Ok(ExecSecret::Block(blocked)),
        };
        let vm = self.d.store.agent_vm(user, agent).await;
        let Some(vm_id) = vm.map_err(|e| store_err(&e))? else {
            return Ok(ExecSecret::Block(exec::no_computer()));
        };
        if need == Need::Approval {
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
        if blocked.reason == exec::REASON_BUSY {
            let own = self.d.store.exec_has_open_window(&window).await;
            if own.map_err(|e| store_err(&e))? {
                self.audit_unattended_window(&pending).await?;
                return Ok(ev);
            }
        }
        Ok(Evaluated {
            decision: blocked,
            ..ev
        })
    }

    async fn audit_unattended_window(&self, pending: &PendingWindow) -> Result<(), Status> {
        let Some(window_use) = &pending.unattended else {
            return Ok(());
        };
        let payload = json!({
            "request_id": self.req.request_id, "tool_ref": self.req.tool_ref,
            "secret": pending.secret, "secret_id": window_use.secret_id, "host": window_use.host,
            "routine_id": window_use.routine_id,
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
