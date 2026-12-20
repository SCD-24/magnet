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

pub(super) enum Origin {
    Routine(String),
    NoRoutine,
    Unresolved,
}
