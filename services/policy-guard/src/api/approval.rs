//! `DecideApproval` and `ConvertApprovalToRule`.
//!
//! The acting user comes only from the OIDC token the guard validates itself; the gRPC caller
//! (the Platform API) is merely allowed to relay it.

use guard_proto::guard::v1::{
    ConvertApprovalToRuleRequest, ConvertApprovalToRuleResponse, DecideApprovalRequest,
    DecideApprovalResponse,
};
use serde_json::{json, Value};
use tonic::Status;

use super::convert::{is_ulid, new_ulid, store_err};
use super::Deps;
use crate::clients::ClientError;
use crate::eval::builtin::is_install_packages;
use crate::eval::{
    parse_destination, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_ROUTINES_DESTINATION, INTERNAL_SKILLS_DESTINATION,
};
use crate::oidc::{step_up_satisfied, OidcError};
use crate::store::{self, ApprovalDetail, NewRule};
use crate::token::unix_now;

/// Event type of a recorded approval decision.
const EVENT_DECIDED: &str = "approval.decided";
/// Risk classes whose approval needs a step-up authentication.
const STEP_UP_RISKS: [&str; 2] = ["write_irreversible", "spend"];

/// `ConvertApprovalToRule` refusal for package installs; the Platform API relays it as `ruleError`.
const INSTALL_NO_RULE: &str = "Package installs always need approval; no rule was saved.";

/// The authenticated user behind a request.
pub(super) struct Actor {
    pub(super) user_id: String,
    pub(super) step_up: bool,
}

enum State {
    Pending,
    Decided(bool),
    Consumed,
    Expired,
}

fn state_of(ap: &ApprovalDetail) -> State {
    match ap.status.as_str() {
        "approved" => State::Decided(true),
        "consumed" => State::Consumed,
        "denied" => State::Decided(false),
        "expired" => State::Expired,
        _ if ap.expired => State::Expired,
        _ => State::Pending,
    }
}

fn failed(reason: &'static str) -> Status {
    Status::failed_precondition(reason)
}

fn require_ulid(id: &str) -> Result<(), Status> {
    if is_ulid(id) {
        Ok(())
    } else {
        Err(Status::invalid_argument("approval_id_must_be_ulid"))
    }
}

fn oidc_status(e: OidcError) -> Status {
    match e {
        OidcError::Invalid => Status::unauthenticated("invalid_token"),
        OidcError::Unavailable => Status::unavailable("idp_unavailable"),
    }
}

fn user_status(e: &ClientError) -> Status {
    match e {
        ClientError::Unavailable(_) => Status::unavailable("dependency_unavailable"),
        _ => Status::permission_denied("unknown_user"),
    }
}

pub(super) async fn authenticate(d: &Deps, token: &str) -> Result<Actor, Status> {
    let id = d.oidc.verify(token).await.map_err(oidc_status)?;
    let user = d.users.resolve_user(&id.issuer, &id.subject).await;
    let now = i64::try_from(unix_now()).unwrap_or(i64::MAX);
    Ok(Actor {
        user_id: user.map_err(|e| user_status(&e))?,
        step_up: step_up_satisfied(&id, &d.step_up, now),
    })
}

async fn load(d: &Deps, actor: &Actor, id: &str) -> Result<ApprovalDetail, Status> {
    let found = d.store.get_approval(&actor.user_id, id).await;
    found
        .map_err(|e| store_err(&e))?
        .ok_or_else(|| Status::not_found("approval_not_found"))
}

fn check_hash(ap: &ApprovalDetail, echoed: &str) -> Result<(), Status> {
    if hex::encode(&ap.action_hash).eq_ignore_ascii_case(echoed.trim()) {
        Ok(())
    } else {
        Err(failed("action_hash_mismatch"))
    }
}

fn require_step_up(actor: &Actor, ap: &ApprovalDetail) -> Result<(), Status> {
    if STEP_UP_RISKS.contains(&ap.risk_class.as_str()) && !actor.step_up {
        Err(failed("step_up_required"))
    } else {
        Ok(())
    }
}

/// `Ok(true)` when the decision still has to be recorded, `Ok(false)` when it already is.
/// Past its deadline every decision fails, even a repeat of one made in time.
fn needs_decision(ap: &ApprovalDetail, approve: bool) -> Result<bool, Status> {
    if ap.expired && ap.status != "consumed" {
        return Err(failed("approval_expired"));
    }
    match state_of(ap) {
        State::Pending => Ok(true),
        State::Decided(was) if was == approve => Ok(false),
        State::Decided(_) | State::Consumed => Err(failed("already_decided")),
        State::Expired => Err(failed("approval_expired")),
    }
}

/// Best-effort: flips a pending approval past its deadline to `expired`.
pub(super) async fn sweep(d: &Deps, actor: &Actor, ap: &ApprovalDetail) {
    if ap.status != "pending" {
        return;
    }
    if let Ok(mut tx) = d.store.begin(&actor.user_id).await {
        if store::mark_expired(&mut tx, &ap.id).await.is_ok() {
            let _ = tx.commit().await;
        }
    }
}

async fn append_decided(
    tx: &mut store::Tx,
    actor: &Actor,
    ap: &ApprovalDetail,
    approve: bool,
    via: Option<&str>,
) -> Result<(), sqlx::Error> {
    let mut payload = json!({
        "approval_id": ap.id, "approved": approve, "decided_by": actor.user_id,
        "request_id": ap.request_id, "action_hash": hex::encode(&ap.action_hash),
        "risk_class": ap.risk_class,
    });
    if let Some(v) = via {
        payload["via"] = json!(v);
    }
    let ids = (&*new_ulid(), &*actor.user_id, &*ap.agent_id, &*ap.task_id);
    store::insert_event(tx, ids, EVENT_DECIDED, &payload).await
}

/// Another call decided concurrently: succeed if it decided the same way.
async fn reconcile(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    approve: bool,
) -> Result<(), Status> {
    let fresh = load(d, actor, &ap.id).await?;
    if needs_decision(&fresh, approve)? {
        return Err(Status::aborted("decision_conflict"));
    }
    Ok(())
}

pub(super) async fn record(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    decision: (bool, Option<&str>),
) -> Result<(), Status> {
    record_with(d, actor, ap, decision, false).await
}

/// Like `record`, but losing the settle race is `approval_not_pending` (no reconciliation).
pub(super) async fn record_strict(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    decision: (bool, Option<&str>),
) -> Result<(), Status> {
    record_with(d, actor, ap, decision, true).await
}

async fn record_with(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    (approve, via): (bool, Option<&str>),
    strict: bool,
) -> Result<(), Status> {
    let mut tx = d
        .store
        .begin(&actor.user_id)
        .await
        .map_err(|e| store_err(&e))?;
    let won = store::decide_approval(&mut tx, &ap.id, approve, &actor.user_id).await;
    if !won.map_err(|e| store_err(&e))? {
        drop(tx);
        if strict {
            return Err(failed("approval_not_pending"));
        }
        return reconcile(d, actor, ap, approve).await;
    }
    append_decided(&mut tx, actor, ap, approve, via)
        .await
        .map_err(|e| store_err(&e))?;
    tx.commit().await.map_err(|e| store_err(&e))
}

/// Expiry and status checks; an expired approval is also marked `expired`.
async fn pending(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    approve: bool,
) -> Result<bool, Status> {
    let state = needs_decision(ap, approve);
    if state.is_err() {
        sweep(d, actor, ap).await;
    }
    state
}

async fn settle(d: &Deps, actor: &Actor, ap: &ApprovalDetail, approve: bool) -> Result<(), Status> {
    if approve {
        require_step_up(actor, ap)?;
    }
    record(d, actor, ap, (approve, None)).await
}

/// The decision is already committed, so a failed signal is only logged. A delivered signal is
/// recorded on the approval; a failure to record it is logged too.
pub(super) async fn signal(d: &Deps, actor: &Actor, ap: &ApprovalDetail, approve: bool) {
    let sent = d
        .signals
        .signal_approval(&ap.task_id, &ap.id, approve)
        .await;
    match sent {
        Ok(()) => record_signalled(d, actor, ap).await,
        Err(e) => tracing::warn!(
            error = %e, approval_id = %ap.id, task_id = %ap.task_id,
            "approval signal failed after commit"
        ),
    }
}

/// Marks the approval as signalled in its own transaction; failures are logged, never returned.
async fn record_signalled(d: &Deps, actor: &Actor, ap: &ApprovalDetail) {
    let marked = async {
        let mut tx = d.store.begin(&actor.user_id).await?;
        store::mark_signalled(&mut tx, &ap.id).await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = marked {
        tracing::warn!(
            error = %e, approval_id = %ap.id, task_id = %ap.task_id,
            "recording approval signal delivery failed"
        );
    }
}

/// Records a user decision on an approval and signals the task workflow.
///
/// A repeat of the same decision is accepted and re-signals (signals are deduplicated by the
/// approval id). A signal failure after commit is logged, not reported.
pub async fn decide(
    d: &Deps,
    req: DecideApprovalRequest,
) -> Result<DecideApprovalResponse, Status> {
    require_ulid(&req.approval_id)?;
    if req.action_hash.trim().is_empty() {
        return Err(Status::invalid_argument("action_hash_required"));
    }
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let ap = load(d, &actor, &req.approval_id).await?;
    let needs = pending(d, &actor, &ap, req.approve).await?;
    check_hash(&ap, &req.action_hash)?;
    if needs {
        settle(d, &actor, &ap, req.approve).await?;
    }
    signal(d, &actor, &ap, req.approve).await;
    Ok(DecideApprovalResponse {
        approval_id: ap.id,
        approved: req.approve,
    })
}

/// Match conditions of the standing rule for an approved action: the tool, plus the destination
/// host for an external destination. The Computer Runtime's `internal:*` destinations have no
/// host, so their rule matches on the tool alone.
fn rule_conditions(ap: &ApprovalDetail) -> Option<Value> {
    let tool_ref = ap.action.get("tool_ref")?.as_str()?;
    let dest = ap.action.get("destination")?.as_str()?;
    if matches!(
        dest,
        INTERNAL_COMPUTER_DESTINATION
            | INTERNAL_FILES_DESTINATION
            | INTERNAL_ROUTINES_DESTINATION
            | INTERNAL_SKILLS_DESTINATION
    ) {
        return Some(json!({"tool_ref": tool_ref}));
    }
    let host = parse_destination(dest, "GET")?.host;
    Some(json!({"tool_ref": tool_ref, "destination_host": host}))
}

async fn create_rule(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    conditions: &Value,
) -> Result<String, Status> {
    let id = new_ulid();
    let rule = NewRule {
        id: &id,
        user_id: &actor.user_id,
        agent_id: &ap.agent_id,
        conditions,
        approval_id: &ap.id,
    };
    let mut tx = d
        .store
        .begin(&actor.user_id)
        .await
        .map_err(|e| store_err(&e))?;
    let rule_id = store::insert_rule_from_approval(&mut tx, &rule).await;
    let rule_id = rule_id.map_err(|e| store_err(&e))?;
    tx.commit().await.map_err(|e| store_err(&e))?;
    Ok(rule_id)
}

/// Turns an approved (never always-ask) action into a standing `allow` rule.
pub async fn convert(
    d: &Deps,
    req: ConvertApprovalToRuleRequest,
) -> Result<ConvertApprovalToRuleResponse, Status> {
    require_ulid(&req.approval_id)?;
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let ap = load(d, &actor, &req.approval_id).await?;
    if !matches!(state_of(&ap), State::Decided(true) | State::Consumed) {
        return Err(failed("not_approved"));
    }
    if ap
        .action
        .get("tool_ref")
        .and_then(Value::as_str)
        .is_some_and(is_install_packages)
    {
        return Err(Status::failed_precondition(INSTALL_NO_RULE));
    }
    require_step_up(&actor, &ap)?;
    let always = d
        .store
        .asked_by_always_ask(&actor.user_id, &ap.request_id)
        .await
        .map_err(|e| store_err(&e))?;
    let conditions = rule_conditions(&ap)
        .filter(|_| !always)
        .ok_or_else(|| failed("not_convertible"))?;
    let rule_id = create_rule(d, &actor, &ap, &conditions).await?;
    Ok(ConvertApprovalToRuleResponse { rule_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approval(tool_ref: &str, destination: &str) -> ApprovalDetail {
        ApprovalDetail {
            id: String::new(),
            task_id: String::new(),
            agent_id: String::new(),
            request_id: String::new(),
            status: "approved".into(),
            expired: false,
            action_hash: Vec::new(),
            risk_class: "read".into(),
            action: json!({"tool_ref": tool_ref, "destination": destination}),
        }
    }

    #[test]
    fn internal_destinations_convert_to_tool_only_conditions() {
        for (tool, dest) in [
            ("computer@1:exec", INTERNAL_COMPUTER_DESTINATION),
            ("files@1:read", INTERNAL_FILES_DESTINATION),
            ("routines@1:list", INTERNAL_ROUTINES_DESTINATION),
            ("skills@1:read", INTERNAL_SKILLS_DESTINATION),
        ] {
            assert_eq!(
                rule_conditions(&approval(tool, dest)),
                Some(json!({"tool_ref": tool})),
                "{dest}"
            );
        }
    }
}
