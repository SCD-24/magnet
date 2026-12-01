//! `ProposeActions` integration tests (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use common::sub_agent::{cleanup, tool_entry, tool_list, SubAgent};
use common::{connect, lazy_store, DbPrincipals, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionBatchOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_actions;
use policy_guard::store::Store;

const ASK_TOOL: &str = "askme@1:send";
const UNKNOWN_TOOL: &str = "ghost@1:send";

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("askme".into(), GrantMode::Approve));
    h.risk.unknown.lock().unwrap().insert(UNKNOWN_TOOL.into());
    Some((seed, h))
}

fn with_tool(mut r: ActionRequest, tool_ref: &str) -> ActionRequest {
    r.tool_ref = tool_ref.into();
    r
}

fn mixed(seed: &Seed) -> Vec<ActionRequest> {
    vec![
        seed.request(),
        with_tool(seed.request(), ASK_TOOL),
        with_tool(seed.request(), UNKNOWN_TOOL),
    ]
}

fn outcomes(out: &ActionBatchOutcome) -> Vec<Outcome> {
    out.results
        .iter()
        .map(|r| match r.result.as_ref().unwrap() {
            Item::Outcome(o) => o.outcome(),
            Item::Error(e) => panic!("unexpected item error {}", e.message),
        })
        .collect()
}

async fn send(h: &Harness, seed: &Seed, actions: Vec<ActionRequest>) -> ActionBatchOutcome {
    propose_actions(&h.deps, &seed.agent, ActionBatch { actions })
        .await
        .unwrap()
}

#[tokio::test]
async fn mixed_batch_decides_independently_with_one_lookup() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let actions = mixed(&seed);
    let out = send(&h, &seed, actions.clone()).await;
    assert_eq!(
        outcomes(&out),
        vec![Outcome::Allow, Outcome::Ask, Outcome::Block]
    );
    for (r, a) in out.results.iter().zip(&actions) {
        assert_eq!(r.request_id, a.request_id);
    }
    assert_eq!(h.risk.batch_calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.risk.single_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.principals.list_grants_calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn resend_replays_and_approval_runs_only_the_ask_item() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let actions = mixed(&seed);
    let first = send(&h, &seed, actions.clone()).await;
    let again = send(&h, &seed, actions.clone()).await;
    assert_eq!(outcomes(&first), outcomes(&again));
    assert_eq!(h.dispatches(), 1);
    seed.set_approval_status(&actions[1].request_id, "approved")
        .await;
    let third = send(&h, &seed, actions).await;
    assert_eq!(
        outcomes(&third),
        vec![Outcome::Allow, Outcome::Allow, Outcome::Block]
    );
    assert_eq!(h.dispatches(), 2);
    seed.cleanup().await;
}

#[tokio::test]
async fn registry_outage_fails_whole_batch() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    h.risk.outage.store(true, Ordering::SeqCst);
    let err = propose_actions(
        &h.deps,
        &seed.agent,
        ActionBatch {
            actions: vec![seed.request()],
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

async fn rejected(actions: Vec<ActionRequest>, caller: &str) -> tonic::Status {
    let h = Harness::new(lazy_store());
    propose_actions(&h.deps, caller, ActionBatch { actions })
        .await
        .unwrap_err()
}

fn req_for(task: &str, agent: &str, n: u8) -> ActionRequest {
    ActionRequest {
        request_id: format!("{n:026}"),
        task_id: task.into(),
        agent_id: agent.into(),
        ..ActionRequest::default()
    }
}

#[tokio::test]
async fn malformed_batches_are_rejected_whole() {
    let (task, agent) = ("0".repeat(26), "1".repeat(26));
    let ok = |n| req_for(&task, &agent, n);
    let e = rejected(vec![], &agent).await;
    assert_eq!(e.code(), tonic::Code::InvalidArgument);
    let e = rejected((0..33).map(ok).collect(), &agent).await;
    assert_eq!(e.code(), tonic::Code::InvalidArgument);
    let e = rejected(vec![ok(1), ok(1)], &agent).await;
    assert_eq!(e.message(), "batch_duplicate_request_id");
    let mut other = ok(2);
    other.task_id = "2".repeat(26);
    let e = rejected(vec![ok(1), other], &agent).await;
    assert_eq!(e.message(), "batch_mixed_task");
    let e = rejected(vec![ok(1)], &"3".repeat(26)).await;
    assert_eq!(e.code(), tonic::Code::PermissionDenied);
    assert_eq!(e.message(), "agent_mismatch");
}

/// The grant-gate reason of an action the agent's grant does not list.
const ACTION_NOT_GRANTED: &str = "action_not_granted";
/// The sub-agent gate's reason for a call outside the ceiling.
const SUB_AGENT_NOT_GRANTED: &str = "sub_agent_tool_not_granted";
const SEND: &str = "mail@1:send";
const READ: &str = "mail@1:read";
const DELETE: &str = "mail@1:delete";

/// A harness whose grants are the real `policy."grant"` rows, with a `mail` grant listing
/// `actions` (NULL = legacy) for a seeded agent.
async fn setup_grant(actions: Option<&[&str]>) -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    seed.add_grant("mail").await;
    seed.set_grant_actions("mail", actions).await;
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    h.deps.principals = Arc::new(DbPrincipals { pool });
    Some((seed, h))
}

fn requests(seed: &Seed, tool_refs: &[&str]) -> Vec<ActionRequest> {
    tool_refs
        .iter()
        .map(|t| with_tool(seed.request(), t))
        .collect()
}

/// `(outcome, reason)` of every item.
fn verdicts(out: &ActionBatchOutcome) -> Vec<(Outcome, String)> {
    out.results
        .iter()
        .map(|r| match r.result.as_ref().unwrap() {
            Item::Outcome(o) => (o.outcome(), o.reason.clone()),
            Item::Error(e) => panic!("unexpected item error {}", e.message),
        })
        .collect()
}

fn blocked(reason: &str) -> (Outcome, String) {
    (Outcome::Block, reason.into())
}

/// #804: the grant list is read once per batch but applied per item's action, not per tool: the
/// granted action passes and the ungranted one of the same tool is blocked, in either order, and
/// the blocked item dispatches nothing.
#[tokio::test]
async fn batch_applies_the_action_list_per_item_in_any_order() {
    let Some((seed, h)) = setup_grant(Some(&["send"])).await else {
        return;
    };
    let out = send(&h, &seed, requests(&seed, &[SEND, READ])).await;
    let v = verdicts(&out);
    assert_eq!(v[0].0, Outcome::Allow, "{}", v[0].1);
    assert_eq!(v[1], blocked(ACTION_NOT_GRANTED));
    assert_eq!(h.dispatches(), 1, "only the granted action dispatches");

    // The ungranted action first, and the same pair twice: no verdict is cached per tool.
    let out = send(&h, &seed, requests(&seed, &[READ, SEND, READ, SEND])).await;
    let v = verdicts(&out);
    assert_eq!(v[0], blocked(ACTION_NOT_GRANTED));
    assert_eq!(v[1].0, Outcome::Allow, "{}", v[1].1);
    assert_eq!(v[2], blocked(ACTION_NOT_GRANTED));
    assert_eq!(v[3].0, Outcome::Allow, "{}", v[3].1);
    assert_eq!(
        h.dispatches(),
        3,
        "each granted item dispatches, no blocked one"
    );
    seed.cleanup().await;
    seed.cleanup_grants().await;
}

/// #804 / #830: a legacy grant without an action list covers no action, so every item of the
/// tool is blocked.
#[tokio::test]
async fn batch_with_a_legacy_null_action_list_blocks_every_item() {
    let Some((seed, h)) = setup_grant(None).await else {
        return;
    };
    let out = send(&h, &seed, requests(&seed, &[SEND, READ])).await;
    assert_eq!(
        verdicts(&out),
        vec![blocked(ACTION_NOT_GRANTED), blocked(ACTION_NOT_GRANTED)]
    );
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
    seed.cleanup_grants().await;
}

/// #804: a batch from a sub-agent task gets both gates per item: the call outside the ceiling is
/// `sub_agent_tool_not_granted`, and the call the ceiling lists but the parent's grant does not is
/// `action_not_granted`.
#[tokio::test]
async fn sub_agent_batch_applies_the_ceiling_and_the_parents_action_list_per_item() {
    let Some((top, h)) = setup_grant(Some(&["send", "delete"])).await else {
        return;
    };
    let ceiling = tool_list(&[tool_entry("mail", &["send", "read"])]);
    let sub = SubAgent::spawned(&top, None, &ceiling).await;
    let out = send(&h, &sub.task, requests(&sub.task, &[SEND, READ, DELETE])).await;
    let v = verdicts(&out);
    assert_eq!(v[0].0, Outcome::Allow, "{}", v[0].1);
    assert_eq!(v[1], blocked(ACTION_NOT_GRANTED));
    assert_eq!(v[2], blocked(SUB_AGENT_NOT_GRANTED));
    assert_eq!(h.dispatches(), 1);
    cleanup(&top).await;
    top.cleanup_grants().await;
}
