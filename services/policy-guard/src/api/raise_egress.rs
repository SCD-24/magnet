//! `RaiseEgressApproval`: an approval card for a host the egress proxy refused.
//!
//! The proxy knows only user, agent, host and port; the card names their egress key (the bare host
//! for the web ports, `host:port` otherwise) wherever a host is named. A skip-all answers Allowed
//! for any key and raises no card; the agent's override does so for a web key only. The run is
//! that of the agent's most recent unfinished task. The card is an ordinary approval of a synthetic action: its hash binds user, agent, task,
//! host and run, and approving it writes the grant the proxy checks. A task nobody attends gets no
//! card, and a host the user denied gets no new one in that run.

use guard_proto::guard::v1::{
    EgressApprovalResult, RaiseEgressApprovalRequest, RaiseEgressApprovalResponse,
};
use serde_json::{json, Value};
use tonic::Status;

use super::channel_approval::new_channel_code;
use super::check_egress::checked_key;
use super::convert::{new_ulid, store_err};
use super::convertible::NOT_CONVERTIBLE;
use super::egress_key::split_key;
use super::gate_facts::note_refused_once;
use super::gate_switches::load_gate_switches;
use super::Deps;
use crate::config::{GateMode, EGRESS_ACTION_KIND, EGRESS_DESTINATION_PREFIX, EGRESS_TOOL_REF};
use crate::eval::gate::{REASON_NOT_ALLOWED, STAGE_GATE};
use crate::eval::{action_hash_value, HashInput};
use crate::store::{self, NewApproval, NewDecision, Store, Tx};

/// Event type of a new approval request (as `record_ask`).
const EVENT_APPROVAL: &str = "approval.requested";
/// The card covers whatever the agent sends to the host, so it is a write, and a reversible one:
/// high-risk actions are approved one by one, through their own tool approval.
const CARD_RISK_CLASS: &str = "write_reversible";
/// Tries at a channel code that no pending approval of the user holds (as `record_ask`).
const CHANNEL_CODE_TRIES: usize = 16;

/// One card to raise: who, where and in which run.
struct Card<'a> {
    user_id: &'a str,
    agent_id: &'a str,
    task_id: &'a str,
    destination: String,
    arguments: Value,
    run_id: &'a str,
}

fn answer(result: EgressApprovalResult, approval_id: String) -> RaiseEgressApprovalResponse {
    RaiseEgressApprovalResponse {
        result: result as i32,
        approval_id,
    }
}

async fn unused_channel_code(tx: &mut Tx, user_id: &str) -> Result<String, sqlx::Error> {
    let existing = store::pending_channel_codes_in(tx, user_id).await?;
    let mut code = new_channel_code();
    for _ in 0..CHANNEL_CODE_TRIES {
        if !existing.contains(&code) {
            break;
        }
        code = new_channel_code();
    }
    Ok(code)
}

fn card_hash(card: &Card<'_>) -> [u8; 32] {
    let input = HashInput {
        user_id: card.user_id,
        agent_id: card.agent_id,
        task_id: card.task_id,
        kind: EGRESS_ACTION_KIND,
        tool_ref: EGRESS_TOOL_REF,
        destination: &card.destination,
        credential_handle: "",
    };
    action_hash_value(&input, &card.arguments)
}

/// Records the gate's ASK that the card answers, as every approval has.
async fn insert_ask(
    tx: &mut Tx,
    card: &Card<'_>,
    (id, request_id): (&str, &str),
    hash: &[u8],
) -> Result<(), sqlx::Error> {
    let decision = NewDecision {
        id,
        user_id: card.user_id,
        agent_id: card.agent_id,
        task_id: card.task_id,
        request_id,
        action_hash: hash,
        outcome: "ask",
        stage: STAGE_GATE,
        reason: REASON_NOT_ALLOWED,
        tool_ref: EGRESS_TOOL_REF,
        sub_agent_id: None,
    };
    store::insert_decision(tx, &decision).await.map(|_| ())
}

fn card_action(card: &Card<'_>) -> Value {
    json!({
        "kind": EGRESS_ACTION_KIND, "tool_ref": EGRESS_TOOL_REF, "destination": card.destination,
        "credential_handle": "", "arguments": card.arguments,
    })
}

/// Stores the approval of the synthetic action.
async fn insert_card_approval(
    tx: &mut Tx,
    card: &Card<'_>,
    (id, request_id): (&str, &str),
    hash: &[u8],
    ttl_secs: i64,
) -> Result<(), sqlx::Error> {
    let action = card_action(card);
    let code = unused_channel_code(tx, card.user_id).await?;
    let approval = NewApproval {
        id,
        user_id: card.user_id,
        agent_id: card.agent_id,
        task_id: card.task_id,
        request_id,
        action_hash: hash,
        risk_class: CARD_RISK_CLASS,
        action: &action,
        ttl_secs,
        channel_code: &code,
        not_convertible_reason: Some(NOT_CONVERTIBLE),
        // No worker proposal behind a proxy-raised card: the origin is unknown, not empty.
        origin: None,
        destination_gate: true,
        sub_agent_id: None,
        pr_stage: None,
        pr_ask_once: false,
        pr_gate_commit: None,
    };
    store::insert_approval(tx, &approval).await
}

/// Writes the decision, the approval and its event, as the ASK path does for a tool call.
async fn insert_card(tx: &mut Tx, card: &Card<'_>, ttl_secs: i64) -> Result<String, sqlx::Error> {
    let (decision_id, approval_id, request_id) = (new_ulid(), new_ulid(), new_ulid());
    let hash = card_hash(card);
    insert_ask(tx, card, (&decision_id, &request_id), &hash).await?;
    insert_card_approval(tx, card, (&approval_id, &request_id), &hash, ttl_secs).await?;
    let payload =
        json!({"approval_id": approval_id, "decision_id": decision_id, "request_id": request_id});
    let id = new_ulid();
    let ids = (&*id, card.user_id, card.agent_id, card.task_id);
    store::insert_event(tx, ids, EVENT_APPROVAL, &payload).await?;
    Ok(approval_id)
}

/// Raises the card unless the user denied the host in this run or one is pending, under a lock per agent, run and host so that concurrent
/// refusals raise one.
async fn raise(d: &Deps, card: &Card<'_>) -> Result<RaiseEgressApprovalResponse, sqlx::Error> {
    let mut tx = d.store.begin(card.user_id).await?;
    let lock = format!(
        "egress_card:{}:{}:{}",
        card.agent_id, card.run_id, card.destination
    );
    store::lock_request(&mut tx, &lock).await?;
    let target = (EGRESS_TOOL_REF, card.destination.as_str(), card.run_id);
    if Store::egress_was_denied(&mut tx, card.agent_id, target).await? {
        return Ok(answer(EgressApprovalResult::Denied, String::new()));
    }
    let pending = Store::pending_egress_approval(&mut tx, card.agent_id, target).await?;
    if let Some(id) = pending {
        return Ok(answer(EgressApprovalResult::AlreadyPending, id));
    }
    let id = insert_card(&mut tx, card, d.approval_ttl_secs).await?;
    tx.commit().await?;
    Ok(answer(EgressApprovalResult::Raised, id))
}

fn new_card<'a>(
    (user_id, agent_id): (&'a str, &'a str),
    host: &str,
    task_id: &'a str,
    run_id: &'a str,
) -> Card<'a> {
    Card {
        user_id,
        agent_id,
        task_id,
        destination: format!("{EGRESS_DESTINATION_PREFIX}{host}"),
        arguments: json!({"host": host, "run_id": run_id}),
        run_id,
    }
}

/// Whether `key` is an egress key on a web port, the only ports the agent's override lifts.
fn is_web_key(key: &str) -> bool {
    matches!(split_key(key).1, 0 | 80 | 443)
}

/// Whether a switch lifts the gate for `key`: a skip-all for any key, the override for a web key.
async fn switch_lifts(d: &Deps, (user_id, agent_id): (&str, &str), key: &str) -> bool {
    let switches = load_gate_switches(d, user_id, agent_id).await;
    switches.skips_all() || (is_web_key(key) && switches.agent_override)
}

/// Whether nobody attends `task_id`. An unknown task counts as attended: it then gets a card.
async fn task_unattended(d: &Deps, task_id: &str) -> Result<bool, sqlx::Error> {
    let task = d.store.task_principal(task_id).await?;
    Ok(task.is_some_and(|t| t.unattended()))
}

/// Raises the card for `host` in the agent's open run, unless the host is allowed by now, there is
/// no such run, or nobody attends its task: that refusal is final and appends the same event as a
/// tool call's, once per task and host.
async fn raise_for_host(
    d: &Deps,
    user_id: &str,
    agent_id: &str,
    host: &str,
) -> Result<RaiseEgressApprovalResponse, sqlx::Error> {
    if d.store.egress_allowed(user_id, agent_id, host).await?
        || switch_lifts(d, (user_id, agent_id), host).await
    {
        return Ok(answer(EgressApprovalResult::Allowed, String::new()));
    }
    let Some((task_id, run_id)) = d.store.open_run(user_id, agent_id).await? else {
        return Ok(answer(EgressApprovalResult::NoRun, String::new()));
    };
    if task_unattended(d, &task_id).await? {
        note_refused_once(d, (user_id, agent_id, &task_id), EGRESS_TOOL_REF, host).await;
        return Ok(answer(EgressApprovalResult::Unattended, String::new()));
    }
    raise(d, &new_card((user_id, agent_id), host, &task_id, &run_id)).await
}

/// Raises at most one pending card per agent, run and egress key, after the agent's ownership check. Only
/// in enforce mode: in any other mode the gate has no effect, so nothing is asked of the user.
pub async fn handle(
    d: &Deps,
    req: RaiseEgressApprovalRequest,
) -> Result<RaiseEgressApprovalResponse, Status> {
    let (user_id, agent_id) = (req.user_id.as_str(), req.agent_id.as_str());
    let key = checked_key(d, user_id, agent_id, (&req.host, req.port)).await?;
    if d.gate_mode != GateMode::Enforce {
        return Ok(answer(EgressApprovalResult::NotEnforcing, String::new()));
    }
    let raised = raise_for_host(d, user_id, agent_id, &key).await;
    raised.map_err(|e| store_err(&e))
}
