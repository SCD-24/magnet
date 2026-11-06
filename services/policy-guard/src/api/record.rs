//! Persisting decisions and approvals, minting the token and dispatching.

use exec_token::{body_hash, Claims, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
use guard_proto::guard::v1::{ActionKind, ActionOutcome, ExecuteRequest, Outcome as PbOutcome};
use serde_json::json;
use tonic::Status;

use super::convert::{
    action_outcome, dispatch_err, from_row, new_ulid, outcome_str, pb_outcome, store_err,
    INVALID_TOOL_ARGUMENTS,
};
use super::decide::Evaluated;
use super::propose::Call;
use crate::clients::ClientError;
use crate::eval::{
    is_runtime_executed, is_worker_executed, labels_to_write, parse_destination, Decision,
    RiskClass,
};
use crate::store::{self, is_unique_violation, DecisionRow, NewDecision, NewToken, Tx};
use crate::token::{self, Minted};

/// Issuer claim of execution tokens.
pub(super) const TOKEN_ISSUER: &str = "policy-guard";
/// Event type of a recorded decision.
const EVENT_DECISION: &str = "policy.decision";
/// Event type noting that the dispatch of a recorded ALLOW was rejected as invalid arguments.
const EVENT_DISPATCH_FAILED: &str = "policy.dispatch_failed";

/// Consumes `approval_id` (when set) in `tx`; false when another call already did. A consumed
/// agent-message approval of a room chain also records its room-chain scope in the same `tx`,
/// so the scope exists only once the approval is actually used.
async fn consume(tx: &mut Tx, approval_id: Option<&str>) -> Result<bool, Status> {
    let Some(a) = approval_id else {
        return Ok(true);
    };
    if !store::consume_approval(tx, a)
        .await
        .map_err(|e| store_err(&e))?
    {
        return Ok(false);
    }
    let scoped = store::record_room_chain_scope(tx, a).await;
    scoped.map_err(|e| store_err(&e))?;
    Ok(true)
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

    /// Persists the decision and its event; returns the decision's `decided_at`.
    pub(super) async fn persist_decision(
        &self,
        tx: &mut Tx,
        id: &str,
        d: &Decision,
    ) -> Result<i64, sqlx::Error> {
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
        let decided_at = store::insert_decision(tx, &new).await?;
        let payload = json!({
            "decision_id": id, "request_id": self.req.request_id,
            "outcome": outcome_str(d.outcome), "stage": d.stage, "reason": d.reason,
            "action_hash": hex::encode(self.hash), "tool_ref": self.req.tool_ref,
        });
        let ids = (new_ulid(), user, agent, task);
        store::insert_event(tx, (&ids.0, ids.1, ids.2, ids.3), EVENT_DECISION, &payload).await?;
        Ok(decided_at)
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
        // `ExecuteFileAction`, which re-check this decision. A routines action is executed by
        // the agent worker itself, with no token.
        if !self.is_dispatched() {
            return self.commit_allow_runtime(ev, approval_id).await;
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
        if !consume(&mut tx, approval_id).await? {
            drop(tx);
            return self.consume_lost().await;
        }
        match self
            .persist_allow(&mut tx, (&did, &jti, &minted.kid), now, ev)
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
    /// files action): recorded, nothing is dispatched and the result is empty. A computer or
    /// files ALLOW carries its action token, minted for it by `with_action_token`; the
    /// decision is committed only once the token is minted.
    async fn commit_allow_runtime(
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
        if !consume(&mut tx, approval_id).await? {
            drop(tx);
            return self.consume_lost().await;
        }
        let decided_at = match self.persist_allow_runtime(&mut tx, &did, ev).await {
            Ok(at) => at,
            Err(e) if is_unique_violation(&e) => {
                drop(tx);
                return self.recorded().await;
            }
            Err(e) => return Err(store_err(&e)),
        };
        let d = &ev.decision;
        let out = action_outcome(&did, PbOutcome::Allow, (&d.stage, &d.reason), "");
        let out = self.with_action_token(out, decided_at)?;
        tx.commit().await.map_err(|e| store_err(&e))?;
        Ok(out)
    }

    /// Labels this ALLOW adds to its task's taint floor: a tool call's, once the gate enforces.
    fn taint_labels(&self, ev: &Evaluated) -> Vec<String> {
        match ev.risk {
            Some(risk) if self.req.kind == ActionKind::ToolCall as i32 => {
                labels_to_write(&self.req.tool_ref, risk, &self.args, self.d.gate_mode)
            }
            _ => Vec::new(),
        }
    }

    /// Raises the task's taint floor by this ALLOW's labels in `tx`, so it commits (or rolls back)
    /// with the decision. No call when there are none (always outside Enforce). Idempotent, so an
    /// approved retry, a supersede or a resume that records the ALLOW again is a no-op.
    async fn write_taint(&self, tx: &mut Tx, ev: &Evaluated) -> Result<(), sqlx::Error> {
        let labels = self.taint_labels(ev);
        if labels.is_empty() {
            return Ok(());
        }
        store::taint_task(tx, &self.req.task_id, &labels).await
    }

    /// The decision of an ALLOW that is not dispatched, with its taint; returns its `decided_at`.
    async fn persist_allow_runtime(
        &self,
        tx: &mut Tx,
        did: &str,
        ev: &Evaluated,
    ) -> Result<i64, sqlx::Error> {
        let decided_at = self.persist_decision(tx, did, &ev.decision).await?;
        self.write_taint(tx, ev).await?;
        Ok(decided_at)
    }

    async fn persist_allow(
        &self,
        tx: &mut Tx,
        (did, jti, kid): (&str, &str, &str),
        now: u64,
        ev: &Evaluated,
    ) -> Result<(), sqlx::Error> {
        self.persist_decision(tx, did, &ev.decision).await?;
        self.write_taint(tx, ev).await?;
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
        self.with_action_token(self.replay(&row), row.decided_at)
    }

    /// True when an ALLOW of this request is dispatched to the executor by the guard.
    pub(super) fn is_dispatched(&self) -> bool {
        let tool_ref = &self.req.tool_ref;
        self.req.kind == ActionKind::ToolCall as i32
            && !is_runtime_executed(tool_ref)
            && !is_worker_executed(tool_ref)
    }

    /// Replay of a recorded decision; `replayed` is set on an ALLOW the guard dispatched.
    pub(super) fn replay(&self, row: &DecisionRow) -> ActionOutcome {
        let mut out = from_row(row, "");
        out.replayed = row.outcome == "allow" && self.is_dispatched();
        out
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
