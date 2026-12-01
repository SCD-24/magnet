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
use crate::eval::routine_grant::{command_action, refusal};
use crate::eval::{Decision, STAGE_HARD};

impl Call<'_> {
    /// The refusal of the routine's grant for this call, or `None` when the stage does not apply
    /// (mode off, not a tool call, not a command-running computer action, not an unattended routine
    /// task) or the grant covers the call. Applies to the task of a routine only: an unattended
    /// task with no routine (a wake, a keep-awake check, a restart continuation) has no grant to
    /// read and is decided as before.
    pub(super) async fn routine_grant_gate(&self) -> Result<Option<Decision>, Status> {
        let mode = self.d.routine_grant_mode;
        let is_call = self.req.kind == ActionKind::ToolCall as i32;
        let (Some(action), Some(routine_id)) = (
            command_action(&self.req.tool_ref),
            self.tp.routine_id.as_deref(),
        ) else {
            return Ok(None);
        };
        let unattended = self.req.unattended || self.tp.unattended();
        if mode == GateMode::Off || !is_call || !unattended {
            return Ok(None);
        }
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
}
