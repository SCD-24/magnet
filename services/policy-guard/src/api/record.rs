//! Persisting decisions and approvals, minting the token and dispatching.

use exec_token::{body_hash, Claims, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
use guard_proto::guard::v1::{ActionKind, ActionOutcome, ExecuteRequest, Outcome as PbOutcome};
use serde_json::json;
use tonic::Status;

use super::convert::{
    action_outcome, dispatch_err, from_row, new_ulid, outcome_str, pb_outcome, risk_name,
    store_err, INVALID_TOOL_ARGUMENTS,
};
use super::decide::Evaluated;
use super::propose::Call;
use crate::clients::ClientError;
use crate::config::UNATTENDED_APPROVAL_TTL_SECS;
use crate::eval::{is_runtime_executed, parse_destination, Decision, RiskClass};
use crate::store::{self, is_unique_violation, NewApproval, NewDecision, NewToken, Tx};
use crate::token::{self, Minted};

/// Issuer claim of execution tokens.
const TOKEN_ISSUER: &str = "policy-guard";
/// Event type of a recorded decision.
const EVENT_DECISION: &str = "policy.decision";
/// Event type noting that the dispatch of a recorded ALLOW was rejected as invalid arguments.
const EVENT_DISPATCH_FAILED: &str = "policy.dispatch_failed";
/// Event type of a new approval request.
const EVENT_APPROVAL: &str = "approval.requested";

/// Lifetime of a new approval: unattended runs get the fixed 24 h, others the configured one.
fn approval_ttl_secs(unattended: bool, configured: i64) -> i64 {
    if unattended {
        UNATTENDED_APPROVAL_TTL_SECS
    } else {
        configured
    }
}

impl Call<'_> {
    /// Persists `ev` (and dispatches on ALLOW). `approval_id` is the approval to consume.
    pub(super) async fn record(
        &self,
        ev: &Evaluated,
        approval_id: Option<&str>,
    ) -> Result<ActionOutcome, Status> {
        match ev.decision.outcome {
            crate::eval::Outcome::Allow => self.commit_allow(ev, approval_id).await,
            crate::eval::Outcome::Ask => self.record_ask(ev).await,
            crate::eval::Outcome::Block => self.record_block(&ev.decision).await,
        }
    }

    async fn persist_decision(
        &self,
        tx: &mut Tx,
        id: &str,
        d: &Decision,
    ) -> Result<(), sqlx::Error> {
        let (user, agent, task) = (&self.tp.user_id, &self.req.agent_id, &self.req.task_id);
        let new = NewDecision {
            id,
            user_id: user,
            agent_id: agent,
            task_id: task,
            request_id: &self.req.request_id,
            action_hash: &self.hash,
            outcome: outcome_str(d.outcome),
            stage: &d.stage,
            reason: &d.reason,
            tool_ref: &self.req.tool_ref,
        };
        store::insert_decision(tx, &new).await?;
        let payload = json!({
            "decision_id": id, "request_id": self.req.request_id,
            "outcome": outcome_str(d.outcome), "stage": d.stage, "reason": d.reason,
            "action_hash": hex::encode(self.hash), "tool_ref": self.req.tool_ref,
        });
        let ids = (new_ulid(), user, agent, task);
        store::insert_event(tx, (&ids.0, ids.1, ids.2, ids.3), EVENT_DECISION, &payload).await
    }

    pub(super) async fn record_block(&self, d: &Decision) -> Result<ActionOutcome, Status> {
        let id = new_ulid();
        let mut tx = self
            .d
            .store
            .begin(&self.tp.user_id)
            .await
            .map_err(|e| store_err(&e))?;
        self.persist_decision(&mut tx, &id, d)
            .await
            .map_err(|e| store_err(&e))?;
        tx.commit().await.map_err(|e| store_err(&e))?;
        Ok(action_outcome(
            &id,
            pb_outcome(d.outcome),
            (&d.stage, &d.reason),
            "",
        ))
    }

    async fn record_ask(&self, ev: &Evaluated) -> Result<ActionOutcome, Status> {
        let (id, approval_id) = (new_ulid(), new_ulid());
        let d = &ev.decision;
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
        self.persist_ask(&mut tx, &id, &approval_id, ev)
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
    ) -> Result<(), sqlx::Error> {
        self.persist_decision(tx, id, &ev.decision).await?;
        let kind = if self.req.kind == ActionKind::Message as i32 {
            "MESSAGE"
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
        let approval = NewApproval {
            id: approval_id,
            user_id: &self.tp.user_id,
            agent_id: &self.req.agent_id,
            task_id: &self.req.task_id,
            request_id: &self.req.request_id,
            action_hash: &self.hash,
            risk_class: risk_name(ev.risk),
            action: &action,
            ttl_secs: approval_ttl_secs(self.req.unattended, self.d.approval_ttl_secs),
            channel_code: &code,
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

    fn claims(&self, jti: &str, now: u64, method: &str, rd: Option<u8>) -> Result<Claims, Status> {
        let read = method == "GET";
        let dst = parse_destination(&self.req.destination, method)
            .ok_or_else(|| Status::internal("destination_invalid"))?;
        Ok(Claims {
            jti: jti.to_string(),
            iss: TOKEN_ISSUER.to_string(),
            aud: AUDIENCE_EGRESS_PROXY.to_string(),
            sub: self.req.agent_id.clone(),
            uid: self.tp.user_id.clone(),
            tid: self.req.task_id.clone(),
            ah: hex::encode(self.hash),
            bh: (!read).then(|| body_hash(&self.req.arguments)),
            dst,
            cred: self.req.credential_handle.clone(),
            iat: now,
            exp: now + MAX_TOKEN_TTL_SECS,
            n: 1,
            rd,
        })
    }

    fn mint(&self, jti: &str, now: u64, method: &str, rd: Option<u8>) -> Result<Minted, Status> {
        let claims = self.claims(jti, now, method, rd)?;
        token::mint(&self.d.keyring.current(), &claims, now).map_err(|e| {
            tracing::error!(error = ?e, "token mint failed");
            Status::unavailable("signing_unavailable")
        })
    }

    async fn commit_allow(
        &self,
        ev: &Evaluated,
        approval_id: Option<&str>,
    ) -> Result<ActionOutcome, Status> {
        // A computer or files action is never dispatched to the executor: the agent worker
        // executes it through the Computer Runtime's `ExecuteComputerAction` /
        // `ExecuteFileAction`, which re-check this decision.
        if self.req.kind != ActionKind::ToolCall as i32 || is_runtime_executed(&self.req.tool_ref) {
            return self.commit_allow_untokened(ev, approval_id).await;
        }
        let (did, jti, now) = (new_ulid(), new_ulid(), token::unix_now());
        let method = if ev.risk == Some(RiskClass::Read) {
            "GET"
        } else {
            "POST"
        };
        let minted = self.mint(&jti, now, method, ev.redirects)?;
        let mut tx = self
            .d
            .store
            .begin(&self.tp.user_id)
            .await
            .map_err(|e| store_err(&e))?;
        if let Some(a) = approval_id {
            if !store::consume_approval(&mut tx, a)
                .await
                .map_err(|e| store_err(&e))?
            {
                drop(tx);
                return self.consume_lost().await;
            }
        }
        match self
            .persist_allow(&mut tx, (&did, &jti, &minted.kid), now, &ev.decision)
            .await
        {
            Ok(()) => tx.commit().await.map_err(|e| store_err(&e))?,
            Err(e) if is_unique_violation(&e) => {
                // Release the connection before reading the winner's decision, so concurrent
                // batch items cannot exhaust the pool while each holds a dead transaction.
                drop(tx);
                return self.recorded().await;
            }
            Err(e) => return Err(store_err(&e)),
        }
        self.dispatch(&did, (&minted, method), &ev.decision).await
    }

    /// ALLOW for an action that is not dispatched by the guard (a message, or a computer or
    /// files action): recorded, but nothing is minted or dispatched and the result is empty.
    async fn commit_allow_untokened(
        &self,
        ev: &Evaluated,
        approval_id: Option<&str>,
    ) -> Result<ActionOutcome, Status> {
        let did = new_ulid();
        let mut tx = self
            .d
            .store
            .begin(&self.tp.user_id)
            .await
            .map_err(|e| store_err(&e))?;
        if let Some(a) = approval_id {
            if !store::consume_approval(&mut tx, a)
                .await
                .map_err(|e| store_err(&e))?
            {
                drop(tx);
                return self.consume_lost().await;
            }
        }
        match self.persist_decision(&mut tx, &did, &ev.decision).await {
            Ok(()) => tx.commit().await.map_err(|e| store_err(&e))?,
            Err(e) if is_unique_violation(&e) => {
                drop(tx);
                return self.recorded().await;
            }
            Err(e) => return Err(store_err(&e)),
        }
        let d = &ev.decision;
        Ok(action_outcome(
            &did,
            PbOutcome::Allow,
            (&d.stage, &d.reason),
            "",
        ))
    }

    async fn persist_allow(
        &self,
        tx: &mut Tx,
        (did, jti, kid): (&str, &str, &str),
        now: u64,
        d: &Decision,
    ) -> Result<(), sqlx::Error> {
        self.persist_decision(tx, did, d).await?;
        let exp = i64::try_from(now + MAX_TOKEN_TTL_SECS).unwrap_or(i64::MAX);
        let row = NewToken {
            jti,
            user_id: &self.tp.user_id,
            agent_id: &self.req.agent_id,
            action_hash: &self.hash,
            destination: &self.req.destination,
            credential_handle: &self.req.credential_handle,
            exp,
            kid,
        };
        store::insert_token(tx, &row).await
    }

    /// The decision already recorded for this request (another call won the race);
    /// `request_id_conflict` when it was made for a different action.
    pub(super) async fn recorded(&self) -> Result<ActionOutcome, Status> {
        let found = self
            .d
            .store
            .latest_decision(&self.tp.user_id, &self.req.request_id)
            .await;
        let row = found
            .map_err(|e| store_err(&e))?
            .ok_or_else(|| Status::internal("decision_missing"))?;
        if row.action_hash != self.hash {
            return Err(Status::invalid_argument("request_id_conflict"));
        }
        Ok(from_row(&row, ""))
    }

    /// Notes on the committed ALLOW that its dispatch was rejected as invalid arguments (the
    /// decision itself stays ALLOW). Best effort: the caller gets the invalid-argument status
    /// either way.
    async fn note_dispatch_invalid(&self, did: &str) {
        let payload = json!({
            "decision_id": did, "request_id": self.req.request_id,
            "tool_ref": self.req.tool_ref, "reason": INVALID_TOOL_ARGUMENTS,
        });
        let (user, agent, task) = (&self.tp.user_id, &self.req.agent_id, &self.req.task_id);
        let noted = async {
            let mut tx = self.d.store.begin(user).await?;
            let id = new_ulid();
            store::insert_event(
                &mut tx,
                (&id, user, agent, task),
                EVENT_DISPATCH_FAILED,
                &payload,
            )
            .await?;
            tx.commit().await
        }
        .await;
        if let Err(e) = noted {
            tracing::warn!(error = %e, "dispatch failure not noted");
        }
    }

    async fn dispatch(
        &self,
        did: &str,
        (minted, method): (&Minted, &str),
        d: &Decision,
    ) -> Result<ActionOutcome, Status> {
        let exec = ExecuteRequest {
            decision_id: did.to_string(),
            request_id: self.req.request_id.clone(),
            task_id: self.req.task_id.clone(),
            agent_id: self.req.agent_id.clone(),
            user_id: self.tp.user_id.clone(),
            tool_ref: self.req.tool_ref.clone(),
            arguments: self.req.arguments.clone(),
            destination: self.req.destination.clone(),
            credential_handle: self.req.credential_handle.clone(),
            execution_token: minted.token.clone(),
            method: method.to_string(),
        };
        let result = match self.d.executor.execute(exec).await {
            Ok(result) => result,
            Err(e) => {
                if e == ClientError::Invalid {
                    self.note_dispatch_invalid(did).await;
                }
                return Err(dispatch_err(&e));
            }
        };
        let mut out = action_outcome(did, PbOutcome::Allow, (&d.stage, &d.reason), "");
        out.result = result;
        Ok(out)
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
