//! The Guard stage of the per-routine grant (#860 F3, section 1): an unattended routine run may
//! start a program (`start_program`, `exec`, `run_job`) only when the grant the user gave that
//! routine covers the exact call. Refuse-only: a covered call is decided by the stages after it,
//! and nothing here lifts the unattended high-risk block, a user rule or an approval.
//!
//! Off by default (`ROUTINE_GRANT_MODE`): `off` reads nothing, `shadow` reads and logs what
//! `enforce` would refuse, `enforce` refuses. Fail closed: with `enforce`, a grant that cannot be
//! read or parsed refuses and a failed read fails the proposal; it never means "no grant needed".

use guard_proto::guard::v1::ActionKind;
use tonic::Status;

use super::convert::store_err;
use super::propose::Call;
use crate::config::GateMode;
use crate::eval::routine_grant::{
    command_action, refusal, Action, CommandAction, REASON_ORIGIN_UNRESOLVED,
};
use crate::eval::{Decision, RESTART_REQUESTER, STAGE_HARD};
use crate::store::RoutineOrigin;

impl Call<'_> {
    /// The refusal of the routine's grant for this call, or `None` when the stage does not apply
    /// (mode off, not a tool call, not a command-running computer action, not an unattended task
    /// of a routine) or the grant covers the call. A task belongs to a routine when its own
    /// `routine_id` is set, or when it descends from one: a delegated child, a sub-agent's task or
    /// a wake of a routine run carries the routine it came from (migration 0304). An unattended
    /// task with no routine anywhere in its lineage (a wake, a keep-awake check, a restart
    /// continuation, which keeps its own rule) has no grant to read and is decided as before. A task whose lineage cannot be
    /// read is refused in `enforce` (`grant_origin_unresolved`), never read as "no routine".
    pub(super) async fn routine_grant_gate(&self) -> Result<Option<Decision>, Status> {
        let mode = self.d.routine_grant_mode;
        let is_call = self.req.kind == ActionKind::ToolCall as i32;
        let Some(action) = command_action(&self.req.tool_ref) else {
            return Ok(None);
        };
        let unattended = self.req.unattended || self.tp.unattended();
        if mode == GateMode::Off || !is_call || !unattended {
            return Ok(None);
        }
        // The runtime's restart continuation restores a program by its exact recorded command and
        // keeps its own rule (`restart_continuation`) for that one `start_program`; its `exec` and
        // `run_job` are read against the routine's grant like any other task of the routine.
        let restores = matches!(action, CommandAction::Grantable(Action::StartProgram))
            && self.tp.routine_id.is_none()
            && self.tp.requested_by.as_deref() == Some(RESTART_REQUESTER);
        if restores {
            return Ok(None);
        }
        let routine_id = match self.routine_of_task().await {
            Ok(Origin::Routine(routine_id)) => routine_id,
            Ok(Origin::NoRoutine) => return Ok(None),
            Ok(Origin::Unresolved) => return Ok(self.origin_refusal(mode)),
            Err(e) if mode == GateMode::Shadow => {
                tracing::warn!(error = %e, "routine origin unreadable (shadow)");
                return Ok(None);
            }
            Err(e) => return Err(store_err(&e)),
        };
        let routine_id = routine_id.as_str();
        let facts = self
            .d
            .store
            .routine_grant_facts(&self.tp.user_id, routine_id)
            .await;
        let facts = match facts {
            Ok(facts) => facts,
            Err(e) if mode == GateMode::Shadow => {
                tracing::warn!(error = %e, routine_id, "routine grant unreadable (shadow)");
                return Ok(None);
            }
            Err(e) => return Err(store_err(&e)),
        };
        let Some(reason) = refusal(facts.as_ref(), &self.req.agent_id, action, &self.args) else {
            return Ok(None);
        };
        if mode == GateMode::Shadow {
            tracing::warn!(
                task_id = %self.req.task_id,
                tool_ref = %self.req.tool_ref,
                routine_id,
                reason,
                "routine grant would refuse (shadow)"
            );
            return Ok(None);
        }
        Ok(Some(Decision::block(STAGE_HARD, reason)))
    }

    /// The routine this unattended task belongs to: its own, else the one it descends from.
    pub(super) async fn routine_of_task(&self) -> Result<Origin, sqlx::Error> {
        if let Some(routine_id) = self.tp.routine_id.as_ref() {
            return Ok(Origin::Routine(routine_id.clone()));
        }
        let found = self
            .d
            .store
            .routine_origin(&self.tp.user_id, &self.req.task_id)
            .await?;
        Ok(match found {
            RoutineOrigin::Routine(routine_id) => Origin::Routine(routine_id),
            RoutineOrigin::None => Origin::NoRoutine,
            RoutineOrigin::Unresolved => Origin::Unresolved,
        })
    }

    /// The refusal for a task whose lineage could not be read: a block in `enforce`, a log line in
    /// `shadow`.
    fn origin_refusal(&self, mode: GateMode) -> Option<Decision> {
        if mode == GateMode::Shadow {
            tracing::warn!(
                task_id = %self.req.task_id,
                tool_ref = %self.req.tool_ref,
                reason = REASON_ORIGIN_UNRESOLVED,
                "routine grant would refuse (shadow)"
            );
            return None;
        }
        Some(Decision::block(STAGE_HARD, REASON_ORIGIN_UNRESOLVED))
    }
}

/// Where an unattended task's routine came from.
pub(super) enum Origin {
    Routine(String),
    NoRoutine,
    Unresolved,
}
