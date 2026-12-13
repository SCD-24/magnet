//! Persisting decisions and approvals, minting the token and dispatching.

use std::time::Instant;

use exec_token::{body_hash, Claims, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
use guard_proto::guard::v1::{ActionKind, ActionOutcome, ExecuteRequest, Outcome as PbOutcome};
use serde_json::json;
use tonic::Status;

use super::convert::{
    action_outcome, dispatch_err, from_row, new_ulid, outcome_str, pb_outcome, store_err,
    INVALID_TOOL_ARGUMENTS,
};
use super::decide::Evaluated;
use super::pr_probe::{HeadCheck, HeadPin};
use super::propose::Call;
use crate::clients::ClientError;
use crate::eval::mcp::mcp_envelope;
use crate::eval::{
    is_runtime_executed, is_worker_executed, labels_to_write, parse_destination, Decision, Outcome,
    RiskClass, STAGE_JUDGE,
};
use crate::store::{self, is_unique_violation, DecisionRow, NewDecision, NewToken, Tx};
use crate::token::{self, Minted};

/// Issuer claim of execution tokens.
pub(super) const TOKEN_ISSUER: &str = "policy-guard";
/// Event type of a recorded decision.
const EVENT_DECISION: &str = "policy.decision";
/// Event type noting that the dispatch of a recorded ALLOW was rejected as invalid arguments.
const EVENT_DISPATCH_FAILED: &str = "policy.dispatch_failed";
/// Event type of the value-free outcome of one tool call.
const EVENT_TOOL_OUTCOME: &str = "tool.outcome";
/// Longest judge reason recorded in a decision event, in characters.
const JUDGE_REASON_MAX_CHARS: usize = 200;
/// Largest dispatch result parsed for an error class.
const MAX_RESULT_PARSE_BYTES: usize = 65_536;
/// Longest accepted `error` token of a dispatch result.
const MAX_ERROR_TOKEN_LEN: usize = 32;
/// Reason of the hard-stage BLOCK of a computer action while the user holds the control lock.
const REASON_CONTROL_HELD: &str = "control_held_by_user";
/// Error class of a tool call not run because the user holds the control lock. Mirrors
/// `CONTROL_HELD_CLASS` in `packages/runtime-contracts/src/control.ts`; keep them equal.
const CONTROL_HELD_CLASS: &str = "not_run:control_held";

/// HTTP method of a dispatch and the guard-built body it sends, if any.
type Wire<'a> = (&'a str, Option<&'a [u8]>);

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

/// The judge's reason as recorded in the event of decision `d`: only a BLOCK or ASK made at the
/// judge stage carries one, with control characters dropped and cut to
/// [`JUDGE_REASON_MAX_CHARS`] characters. `None` when empty.
fn recordable_judge_reason(d: &Decision, reason: Option<&str>) -> Option<String> {
    if d.stage != STAGE_JUDGE || d.outcome == Outcome::Allow {
        return None;
    }
    let clean: String = reason?
        .chars()
        .filter(|c| !c.is_control())
        .take(JUDGE_REASON_MAX_CHARS)
        .collect();
    (!clean.is_empty()).then_some(clean)
}

impl Call<'_> {
    /// Persists `ev` (and dispatches on ALLOW). `approval_id` is the approval to consume.
    pub(super) async fn record(
        &self,
        ev: &Evaluated,
        approval_id: Option<&str>,
    ) -> Result<ActionOutcome, Status> {
        match ev.decision.outcome {
            crate::eval::Outcome::Allow => {
                let allowed = self.commit_allow(ev, approval_id).await;
                // A window opened for this ALLOW stays only while the ALLOW stands: a failed
                // commit, or a recorded answer that is not an ALLOW (an approval that expired or
                // was consumed elsewhere), leaves nothing open for a command that will not run.
                if allowed
                    .as_ref()
                    .map_or(true, |o| o.outcome() != PbOutcome::Allow)
                {
                    self.close_unrecorded_exec_window().await;
                }
                allowed
            }
            crate::eval::Outcome::Ask => self.record_ask(ev).await,
            crate::eval::Outcome::Block => {
                self.record_judged_block(&ev.decision, ev.judge_reason.as_deref())
                    .await
            }
        }
    }

    /// Persists the decision and its event; returns the decision's `decided_at`.
    pub(super) async fn persist_decision(
        &self,
        tx: &mut Tx,
        id: &str,
        d: &Decision,
        judge_reason: Option<&str>,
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
            sub_agent_id: self.sub.as_ref().map(|s| s.id.as_str()),
        };
        let decided_at = store::insert_decision(tx, &new).await?;
        let mut payload = json!({
            "decision_id": id, "request_id": self.req.request_id,
            "outcome": outcome_str(d.outcome), "stage": d.stage, "reason": d.reason,
            "action_hash": hex::encode(self.hash), "tool_ref": self.req.tool_ref,
        });
        if let Some(sub) = &self.sub {
            payload["sub_agent_id"] = json!(sub.id);
        }
        // The name of the secret an exec asked for, never a value: opening is logged with the agent.
        if let Some(name) = self.with_secret_name() {
            payload["with_secret"] = json!(name);
        }
        if let Some(why) = recordable_judge_reason(d, judge_reason) {
            payload["judge_reason"] = json!(why);
        }
        let ids = (new_ulid(), user, agent, task);
        store::insert_event(tx, (&ids.0, ids.1, ids.2, ids.3), EVENT_DECISION, &payload).await?;
        Ok(decided_at)
    }

    pub(super) async fn record_block(&self, d: &Decision) -> Result<ActionOutcome, Status> {
        self.record_judged_block(d, None).await
    }

    /// [`Self::record_block`], with the judge's reason for the event of a judge-stage BLOCK.
    async fn record_judged_block(
        &self,
        d: &Decision,
        judge_reason: Option<&str>,
    ) -> Result<ActionOutcome, Status> {
        let id = new_ulid();
        let mut tx = self
            .d
            .store
            .begin(&self.tp.user_id)
            .await
            .map_err(|e| store_err(&e))?;
        self.persist_decision(&mut tx, &id, d, judge_reason)
            .await
            .map_err(|e| store_err(&e))?;
        tx.commit().await.map_err(|e| store_err(&e))?;
        let out = action_outcome(&id, pb_outcome(d.outcome), (&d.stage, &d.reason), "");
        if self.req.kind == ActionKind::ToolCall as i32 {
            let class = blocked_error_class(&d.reason).to_string();
            let blocked = CallOutcome::new("blocked", class, None, None);
            self.note_outcome(&id, blocked).await;
        }
        Ok(out)
    }

    /// Claims of the token for a dispatch of `body` (the guard-built body; the arguments when
    /// `None`) with `method`: `bh` covers `body` whenever there is one, else a non-GET's arguments.
    fn claims(
        &self,
        jti: &str,
        now: u64,
        wire: Wire<'_>,
        rd: Option<u8>,
    ) -> Result<Claims, Status> {
        let (method, body) = wire;
        let bh = match body {
            Some(body) => Some(body_hash(body)),
            None => (method != "GET").then(|| body_hash(&self.req.arguments)),
        };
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
            bh,
            dst,
            cred: self.credential(),
            iat: now,
            exp: now + MAX_TOKEN_TTL_SECS,
            n: 1,
            rd,
        })
    }

    fn mint(&self, jti: &str, now: u64, wire: Wire<'_>, rd: Option<u8>) -> Result<Minted, Status> {
        let claims = self.claims(jti, now, wire, rd)?;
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
        let pin = match self.pr_head_stop(ev).await? {
            HeadCheck::Stop(stopped) => return Ok(stopped),
            HeadCheck::Go(pin) => pin,
        };
        let (did, jti, now) = (new_ulid(), new_ulid(), token::unix_now());
        let (method, body, sent_head) = self.wire(&did, ev, pin.as_ref());
        let wire = (method, body.as_deref());
        let minted = self.mint(&jti, now, wire, ev.redirects)?;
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
        self.dispatch(&did, (&minted, wire), (&ev.decision, sent_head))
            .await
    }

    /// Method and guard-built body of decision `did`'s dispatch: an MCP tool always POSTs its
    /// JSON-RPC envelope; any other tool GETs for a read and POSTs its arguments otherwise. A
    /// verified `pin` is added to the envelope's arguments only: the agent's own arguments, the
    /// action hash and the approval stay as proposed, and the token's body hash covers what is sent.
    /// The third value is the head that was put in the body, `None` when none was.
    fn wire(
        &self,
        did: &str,
        ev: &Evaluated,
        pin: Option<&HeadPin>,
    ) -> (&'static str, Option<Vec<u8>>, Option<String>) {
        if let Some(tool) = ev.mcp_tool.as_deref() {
            let mut args = self.args.clone();
            let sent = pin.and_then(|pin| insert_head(&mut args, pin));
            return ("POST", Some(mcp_envelope(did, tool, &args)), sent);
        }
        if let Some(send) = self.send_args() {
            // A `secrets@1:send` names its own method, and POSTs only its `body` argument, which
            // the token's body hash covers; the registry's risk class never picks either.
            let body = (send.method == "POST").then(|| send.body_bytes());
            return (send.method, body, None);
        }
        let method = if ev.risk == Some(RiskClass::Read) {
            "GET"
        } else {
            "POST"
        };
        (method, None, None)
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
        let labels = self.paste_view_labels(self.taint_labels(ev)).await;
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
        let persisted = self.persist_allow_runtime(&mut tx, (&did, &labels), ev);
        let decided_at = match persisted.await {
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

    /// Raises the task's taint floor by this ALLOW's `labels` in `tx`, so it commits (or rolls
    /// back) with the decision. No call when there are none (outside Enforce, only an MCP tool has
    /// any). Idempotent, so an approved retry, a supersede or a resume that records the ALLOW again
    /// is a no-op.
    async fn write_taint(&self, tx: &mut Tx, labels: &[String]) -> Result<(), sqlx::Error> {
        if labels.is_empty() {
            return Ok(());
        }
        store::taint_task(tx, &self.req.task_id, labels).await
    }

    /// The decision `did` of an ALLOW that is not dispatched, with its taint `labels`; returns its
    /// `decided_at`.
    async fn persist_allow_runtime(
        &self,
        tx: &mut Tx,
        (did, labels): (&str, &[String]),
        ev: &Evaluated,
    ) -> Result<i64, sqlx::Error> {
        let decided_at = self.persist_decision(tx, did, &ev.decision, None).await?;
        self.write_taint(tx, labels).await?;
        Ok(decided_at)
    }

    async fn persist_allow(
        &self,
        tx: &mut Tx,
        (did, jti, kid): (&str, &str, &str),
        now: u64,
        ev: &Evaluated,
    ) -> Result<(), sqlx::Error> {
        self.persist_decision(tx, did, &ev.decision, None).await?;
        self.write_taint(tx, &self.taint_labels(ev)).await?;
        let exp = i64::try_from(now + MAX_TOKEN_TTL_SECS).unwrap_or(i64::MAX);
        let credential = self.credential();
        let row = NewToken {
            jti,
            user_id: &self.tp.user_id,
            agent_id: &self.req.agent_id,
            action_hash: &self.hash,
            destination: &self.req.destination,
            credential_handle: &credential,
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

    /// Appends the `tool.outcome` event of a dispatched or blocked tool call, in its own
    /// transaction. Best effort: runs after the reply is composed, and a failure is only logged.
    async fn note_outcome(&self, did: &str, o: CallOutcome) {
        let payload = self.outcome_payload(did, &o);
        let (user, agent, task) = (&self.tp.user_id, &self.req.agent_id, &self.req.task_id);
        let id = new_ulid();
        let noted = self
            .d
            .store
            .append_task_event((&id, user, agent, task), EVENT_TOOL_OUTCOME, &payload)
            .await;
        if let Err(e) = noted {
            tracing::warn!(error = %e, "tool outcome not noted");
        }
    }

    /// The `tool.outcome` payload: the call's shape (argument key names only), never values.
    fn outcome_payload(&self, did: &str, o: &CallOutcome) -> serde_json::Value {
        let shape = call_shape::shape_of_arguments(&self.req.tool_ref, &self.args);
        let tool_ref = &self.req.tool_ref;
        let action = tool_ref
            .rsplit_once(':')
            .map(|(_, a)| a)
            .filter(|a| !a.is_empty())
            .unwrap_or(tool_ref);
        let mut call = json!({"tool": tool_ref, "program": shape.program, "names": shape.names});
        if let Some(sub) = shape.subcommand {
            call["subcommand"] = json!(sub);
        }
        let mut payload = json!({
            "taskId": self.req.task_id, "agentId": self.req.agent_id,
            "toolRef": tool_ref, "action": action, "requestId": self.req.request_id,
            "decisionId": did, "callShape": call, "status": o.status,
            "errorClass": o.error_class, "taint": self.req.taint,
        });
        if let Some(sub) = &self.sub {
            payload["subAgentId"] = json!(sub.id);
        }
        if let Some(ms) = o.duration_ms {
            payload["durationMs"] = json!(ms);
        }
        if let Some(bytes) = o.result_bytes {
            payload["resultBytes"] = json!(bytes);
        }
        if let Some(sha) = &o.expected_head_sha {
            payload["expectedHeadSha"] = json!(sha);
        }
        payload
    }

    async fn dispatch(
        &self,
        did: &str,
        (minted, (method, body)): (&Minted, Wire<'_>),
        (d, head): (&Decision, Option<String>),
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
            credential_handle: self.credential(),
            execution_token: minted.token.clone(),
            method: method.to_string(),
            request_body: body.map_or_default(<[u8]>::to_vec),
        };
        let started = Instant::now();
        let executed = self.d.executor.execute(exec).await;
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let result = match executed {
            Ok(result) => result,
            Err(e) => {
                if e == ClientError::Invalid {
                    self.note_dispatch_invalid(did).await;
                }
                let class = format!("dispatch:{}", client_error_name(&e));
                let failed = CallOutcome::new("error", class, Some(duration_ms), None);
                let failed = failed.with_head(head);
                self.note_outcome(did, failed).await;
                return Err(dispatch_err(&e));
            }
        };
        let class = result_error_class(&result);
        let status = if class == "ok" { "ok" } else { "error" };
        let done = CallOutcome::new(status, class, Some(duration_ms), Some(result.len()));
        let done = done.with_head(head);
        let mut out = action_outcome(did, PbOutcome::Allow, (&d.stage, &d.reason), "");
        out.result = result;
        self.note_outcome(did, done).await;
        Ok(out)
    }
}

/// How one tool call ended, as written to its `tool.outcome` event.
struct CallOutcome {
    status: &'static str,
    error_class: String,
    duration_ms: Option<u64>,
    result_bytes: Option<usize>,
    /// The head commit the Guard verified and sent as the merge's expected head, if it did.
    expected_head_sha: Option<String>,
}

impl CallOutcome {
    fn new(
        status: &'static str,
        error_class: String,
        duration_ms: Option<u64>,
        result_bytes: Option<usize>,
    ) -> Self {
        Self {
            status,
            error_class,
            duration_ms,
            result_bytes,
            expected_head_sha: None,
        }
    }

    fn with_head(mut self, head: Option<String>) -> Self {
        self.expected_head_sha = head;
        self
    }
}

/// Puts the verified head into the call's JSON object arguments; returns it only when it was
/// inserted, so the record never names a head that was not sent.
fn insert_head(args: &mut serde_json::Value, pin: &HeadPin) -> Option<String> {
    args.as_object_mut()?
        .insert(pin.arg.clone(), json!(pin.sha));
    Some(pin.sha.clone())
}

/// Error class of the `tool.outcome` of a tool call blocked for `reason`.
fn blocked_error_class(reason: &str) -> &'static str {
    if reason == REASON_CONTROL_HELD {
        CONTROL_HELD_CLASS
    } else {
        call_shape::BLOCKED
    }
}

/// The variant name of `e`, never its detail.
fn client_error_name(e: &ClientError) -> &'static str {
    match e {
        ClientError::NotFound => "NotFound",
        ClientError::Invalid => "Invalid",
        ClientError::Unavailable(_) => "Unavailable",
        ClientError::FailedPrecondition(_) => "FailedPrecondition",
    }
}

/// Error class of a dispatch result: reads only the top-level `status` (a number, as an HTTP
/// class) and `error` (a string, kept only when it is itself a short token) keys of a result of
/// at most 64 KB; `ok` when neither indicates a failure or the result is not such JSON.
fn result_error_class(result: &[u8]) -> String {
    const OK: &str = "ok";
    if result.len() > MAX_RESULT_PARSE_BYTES {
        return OK.to_string();
    }
    let Ok(serde_json::Value::Object(top)) = serde_json::from_slice(result) else {
        return OK.to_string();
    };
    if let Some(code) = top.get("status").and_then(serde_json::Value::as_u64) {
        if let Ok(code) = u16::try_from(code) {
            if code >= 400 {
                return call_shape::http_error_class(code);
            }
        }
    }
    match top.get("error").and_then(serde_json::Value::as_str) {
        Some(e) if !e.is_empty() => {
            let token = e.len() <= MAX_ERROR_TOKEN_LEN
                && e.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'));
            if token {
                format!("error:{e}")
            } else {
                "error".to_string()
            }
        }
        _ => OK.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        blocked_error_class, client_error_name, recordable_judge_reason, result_error_class,
        JUDGE_REASON_MAX_CHARS,
    };
    use crate::clients::ClientError;
    use crate::eval::{Decision, STAGE_JUDGE};

    #[test]
    fn result_class_reads_status_and_error_only() {
        assert_eq!(result_error_class(br#"{"ok":true}"#), "ok");
        assert_eq!(result_error_class(br#"{"status":200}"#), "ok");
        assert_eq!(result_error_class(br#"{"status":503}"#), "http:5xx");
        assert_eq!(
            result_error_class(br#"{"status":404,"error":"x"}"#),
            "http:4xx"
        );
        assert_eq!(
            result_error_class(br#"{"error":"rate_limited"}"#),
            "error:rate_limited"
        );
        assert_eq!(result_error_class(br"[1]"), "ok");
        assert_eq!(result_error_class(b"not json"), "ok");
    }

    #[test]
    fn result_class_never_carries_message_text() {
        let class = result_error_class(br#"{"error":"token sk-abc for bob@x.io failed"}"#);
        assert_eq!(class, "error");
        let long = format!(r#"{{"error":"{}"}}"#, "a".repeat(40));
        assert_eq!(result_error_class(long.as_bytes()), "error");
    }

    #[test]
    fn oversized_result_is_not_parsed() {
        let big = format!(r#"{{"status":500,"pad":"{}"}}"#, "a".repeat(70_000));
        assert_eq!(result_error_class(big.as_bytes()), "ok");
    }

    #[test]
    fn control_held_block_has_its_own_class() {
        assert_eq!(
            blocked_error_class("control_held_by_user"),
            "not_run:control_held"
        );
        assert_eq!(blocked_error_class("rule_deny"), call_shape::BLOCKED);
        assert_eq!(blocked_error_class("no_grant"), "blocked");
    }

    #[test]
    fn a_judge_reason_is_recorded_only_for_a_judge_stage_block_or_ask() {
        let (block, ask) = (
            Decision::block(STAGE_JUDGE, "judge_block"),
            Decision::ask(STAGE_JUDGE, "judge_ask"),
        );
        assert_eq!(
            recordable_judge_reason(&block, Some("why")).as_deref(),
            Some("why")
        );
        assert_eq!(
            recordable_judge_reason(&ask, Some("why")).as_deref(),
            Some("why")
        );
        assert_eq!(recordable_judge_reason(&block, None), None);
        assert_eq!(recordable_judge_reason(&block, Some("\n\t")), None);
        for other in [
            Decision::allow(STAGE_JUDGE, "judge_allow"),
            Decision::block("pr", "pr_block"),
            Decision::ask("pr", "pr_approval"),
            Decision::ask("user_rules", "rule_ask"),
        ] {
            assert_eq!(
                recordable_judge_reason(&other, Some("why")),
                None,
                "{other:?}"
            );
        }
    }

    #[test]
    fn a_judge_reason_loses_control_characters_and_stops_at_200_characters() {
        let block = Decision::block(STAGE_JUDGE, "judge_block");
        let got = recordable_judge_reason(&block, Some("a\nb\u{7}c\u{1b}[0md")).unwrap();
        assert_eq!(got, "abc[0md");
        let long = "é".repeat(300);
        let got = recordable_judge_reason(&block, Some(&long)).unwrap();
        assert_eq!(got.chars().count(), JUDGE_REASON_MAX_CHARS);
    }

    #[test]
    fn client_error_name_drops_detail() {
        let e = ClientError::Unavailable("secret detail".into());
        assert_eq!(client_error_name(&e), "Unavailable");
    }
}

#[cfg(test)]
mod head_tests {
    use super::*;

    fn pin() -> HeadPin {
        HeadPin {
            arg: "expectedHeadSha".into(),
            sha: "a".repeat(40),
        }
    }

    #[test]
    fn the_head_is_recorded_only_when_it_was_inserted() {
        let mut object = json!({"number": 7});
        assert_eq!(insert_head(&mut object, &pin()), Some("a".repeat(40)));
        assert_eq!(object["expectedHeadSha"], "a".repeat(40));
        for mut other in [json!([1]), json!("x"), json!(null), json!(7)] {
            let before = other.clone();
            assert_eq!(insert_head(&mut other, &pin()), None);
            assert_eq!(other, before);
        }
    }
}
