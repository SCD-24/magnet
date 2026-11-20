//! Idempotent replay of a recorded request, including the approved-ASK exception.

use guard_proto::guard::v1::{ActionOutcome, Outcome as PbOutcome};
use tonic::Status;

use super::convert::{action_outcome, from_row, store_err};
use super::propose::Call;
use crate::eval::{Decision, Outcome};
use crate::store::{ApprovalRow, DecisionRow};

/// Stage reported for approval-derived outcomes.
const STAGE_APPROVAL: &str = "approval";

enum State {
    Pending,
    Approved,
    Denied,
    Expired,
    Consumed,
}

fn state_of(ap: &ApprovalRow) -> State {
    match ap.status.as_str() {
        "denied" => State::Denied,
        "consumed" => State::Consumed,
        "expired" => State::Expired,
        _ if ap.expired => State::Expired,
        "approved" => State::Approved,
        _ => State::Pending,
    }
}

fn ask_outcome(prior: &DecisionRow, ap: &ApprovalRow) -> ActionOutcome {
    from_row(prior, &ap.id)
}

impl Call<'_> {
    /// Replays the recorded decision for a repeated `request_id`.
    pub(super) async fn resume(&self, prior: DecisionRow) -> Result<ActionOutcome, Status> {
        if prior.action_hash != self.hash {
            return Err(Status::invalid_argument("request_id_conflict"));
        }
        if prior.outcome != "ask" {
            return self.with_action_token(self.replay(&prior), prior.decided_at);
        }
        let found = self
            .d
            .store
            .approval_for_request(&self.tp.user_id, &self.req.request_id)
            .await;
        let Some(ap) = found.map_err(|e| store_err(&e))? else {
            return Ok(from_row(&prior, ""));
        };
        match state_of(&ap) {
            State::Pending => Ok(ask_outcome(&prior, &ap)),
            // A concurrent retry consumed the approval after `prior` was read:
            // its ALLOW is now the recorded outcome.
            State::Consumed => self.recorded().await,
            State::Denied => Ok(action_outcome(
                &prior.id,
                PbOutcome::Deny,
                (STAGE_APPROVAL, "approval_denied"),
                &ap.id,
            )),
            State::Expired => Ok(action_outcome(
                &prior.id,
                PbOutcome::Expired,
                (STAGE_APPROVAL, "approval_expired"),
                &ap.id,
            )),
            State::Approved => self.resume_approved(&prior, &ap).await,
        }
    }

    /// The approval could not be consumed: expired meanwhile, or another call consumed it.
    pub(super) async fn consume_lost(&self) -> Result<ActionOutcome, Status> {
        let found = self
            .d
            .store
            .approval_for_request(&self.tp.user_id, &self.req.request_id)
            .await;
        let recorded = self.recorded().await?;
        match found.map_err(|e| store_err(&e))? {
            Some(ap) if ap.status != "consumed" && ap.expired => Ok(action_outcome(
                &recorded.decision_id,
                PbOutcome::Expired,
                (STAGE_APPROVAL, "approval_expired"),
                &ap.id,
            )),
            _ => Ok(recorded),
        }
    }

    async fn resume_approved(
        &self,
        prior: &DecisionRow,
        ap: &ApprovalRow,
    ) -> Result<ActionOutcome, Status> {
        if ap.action_hash != self.hash {
            let d = Decision::block(STAGE_APPROVAL, "approval_hash_mismatch");
            return self.record_block(&d).await;
        }
        let ev = self.decide(true).await?;
        match ev.decision.outcome {
            Outcome::Ask => Ok(ask_outcome(prior, ap)),
            Outcome::Allow => self.record(&ev, Some(&ap.id)).await,
            Outcome::Block => {
                let out = self.record(&ev, Some(&ap.id)).await?;
                self.note_pr_block(&ev).await;
                Ok(out)
            }
        }
    }
}
