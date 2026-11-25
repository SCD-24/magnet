//! The ASK path: persisting the decision and its approval request.

use guard_proto::guard::v1::{ActionKind, ActionOutcome, Outcome as PbOutcome};
use serde_json::json;
use tonic::Status;

use super::convert::{action_outcome, new_ulid, risk_name, store_err};
use super::decide::Evaluated;
use super::propose::Call;
use crate::config::UNATTENDED_APPROVAL_TTL_SECS;
use crate::eval::gate::STAGE_GATE;
use crate::store::{self, NewApproval, Tx};

/// Event type of a new approval request.
const EVENT_APPROVAL: &str = "approval.requested";
/// Why an approval of the pull-request stage never becomes a standing rule.
const PR_NOT_CONVERTIBLE: &str = "pr_approval";

/// Lifetime of a new approval: unattended runs get the fixed 24 h, others the configured one.
fn approval_ttl_secs(unattended: bool, configured: i64) -> i64 {
    if unattended {
        UNATTENDED_APPROVAL_TTL_SECS
    } else {
        configured
    }
}

impl Call<'_> {
    pub(super) async fn record_ask(&self, ev: &Evaluated) -> Result<ActionOutcome, Status> {
        let (id, approval_id) = (new_ulid(), new_ulid());
        let d = &ev.decision;
        let probed = self.pr_ask_commit(ev).await?;
        let mut tx = self
            .d
            .store
            .begin(&self.tp.user_id)
            .await
            .map_err(|e| store_err(&e))?;
        if let Some(prior) = self.claim_request(&mut tx).await? {
            drop(tx);
            return Box::pin(self.resume(prior)).await;
        }
        self.persist_ask(&mut tx, &id, &approval_id, ev, probed.as_deref())
            .await
            .map_err(|e| store_err(&e))?;
        tx.commit().await.map_err(|e| store_err(&e))?;
        Ok(action_outcome(
            &id,
            PbOutcome::Ask,
            (&d.stage, &d.reason),
            &approval_id,
        ))
    }

    /// Serializes first-time recording per request; returns a decision a racer already made.
    async fn claim_request(&self, tx: &mut Tx) -> Result<Option<store::DecisionRow>, Status> {
        let rid = &self.req.request_id;
        store::lock_request(tx, rid)
            .await
            .map_err(|e| store_err(&e))?;
        store::latest_decision_in(tx, rid)
            .await
            .map_err(|e| store_err(&e))
    }

    async fn persist_ask(
        &self,
        tx: &mut Tx,
        id: &str,
        approval_id: &str,
        ev: &Evaluated,
        probed: Option<&str>,
    ) -> Result<(), sqlx::Error> {
        self.persist_decision(tx, id, &ev.decision, ev.judge_reason.as_deref())
            .await?;
        let kind = if self.req.kind == ActionKind::Message as i32 {
            "MESSAGE"
        } else if self.req.kind == ActionKind::Delegate as i32 {
            "DELEGATE"
        } else if self.req.kind == ActionKind::SpawnSubagent as i32 {
            "SPAWN_SUBAGENT"
        } else {
            "TOOL_CALL"
        };
        let action = json!({
            "kind": kind, "tool_ref": self.req.tool_ref,
            "destination": self.req.destination, "credential_handle": self.req.credential_handle,
            "arguments": self.args,
        });
        let existing = store::pending_channel_codes_in(tx, &self.tp.user_id).await?;
        let mut code = super::channel_approval::new_channel_code();
        for _ in 0..16 {
            if !existing.contains(&code) {
                break;
            }
            code = super::channel_approval::new_channel_code();
        }
        let origin = super::origin::normalize(self.req.origin_json.as_deref());
        let approval = NewApproval {
            id: approval_id,
            user_id: &self.tp.user_id,
            agent_id: &self.req.agent_id,
            task_id: &self.req.task_id,
            request_id: &self.req.request_id,
            action_hash: &self.hash,
            risk_class: risk_name(ev.risk),
            action: &action,
            ttl_secs: approval_ttl_secs(
                self.req.unattended || self.tp.unattended(),
                self.d.approval_ttl_secs,
            ),
            channel_code: &code,
            not_convertible_reason: if ev.pr.is_some() {
                Some(PR_NOT_CONVERTIBLE)
            } else {
                super::convertible::not_convertible_reason(&action)
            },
            origin: origin.as_ref(),
            destination_gate: ev.decision.stage == STAGE_GATE,
            sub_agent_id: self.sub.as_ref().map(|s| s.id.as_str()),
            pr_stage: ev.pr.as_ref().map(|m| m.role.as_str()),
            pr_ask_once: ev.pr.as_ref().is_some_and(|m| m.ask_once),
            pr_gate_commit: probed.or(ev.pr.as_ref().and_then(|m| m.gate_commit.as_deref())),
        };
        store::insert_approval(tx, &approval).await?;
        let payload = json!({"approval_id": approval_id, "decision_id": id, "request_id": self.req.request_id});
        let ids = (
            new_ulid(),
            &self.tp.user_id,
            &self.req.agent_id,
            &self.req.task_id,
        );
        store::insert_event(tx, (&ids.0, ids.1, ids.2, ids.3), EVENT_APPROVAL, &payload).await
    }
}

#[cfg(test)]
mod tests {
    use super::approval_ttl_secs;

    #[test]
    fn unattended_approvals_expire_after_24_hours() {
        assert_eq!(approval_ttl_secs(true, 3600), 86_400);
        assert_eq!(approval_ttl_secs(true, 999_999), 86_400);
    }

    #[test]
    fn attended_approvals_keep_the_configured_ttl() {
        assert_eq!(approval_ttl_secs(false, 3600), 3600);
    }
}
