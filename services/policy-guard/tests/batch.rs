//! `ProposeActions` integration tests (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use std::sync::atomic::Ordering;

use common::{connect, lazy_store, Harness, Seed};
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
