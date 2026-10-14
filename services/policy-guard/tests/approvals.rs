//! Approval lifecycle integration tests (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{ActionKind, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::store::Store;

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    Some((seed, h))
}

async fn ask(h: &Harness, seed: &Seed) -> (ActionRequest, String) {
    let req = seed.request();
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    (req, out.approval_id)
}

async fn outcome_of(h: &Harness, seed: &Seed, req: &ActionRequest) -> Outcome {
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap()
        .outcome()
}

#[tokio::test]
async fn ask_creates_pending_approval_and_event() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, approval_id) = ask(&h, &seed).await;
    assert_ne!(approval_id, "");
    let mut tx = seed.tx().await;
    let (status, future, rid): (String, bool, String) = sqlx::query_as(
        "SELECT status, expires_at > now(), request_id::text FROM policy.approval \
         WHERE id = $1::text",
    )
    .bind(&approval_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(status, "pending");
    assert!(future);
    assert_eq!(rid, req.request_id);
    let (events,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM event_log.event WHERE type = 'approval.requested' \
         AND task_id = $1::text",
    )
    .bind(&seed.task)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(events, 1);
    tx.rollback().await.unwrap();
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn retry_follows_approval_state() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, _) = ask(&h, &seed).await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Ask);
    seed.set_approval_status(&req.request_id, "denied").await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Deny);
    seed.set_approval_status(&req.request_id, "expired").await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Expired);

    let (req2, _) = ask(&h, &seed).await;
    seed.expire_approval(&req2.request_id).await;
    assert_eq!(outcome_of(&h, &seed, &req2).await, Outcome::Expired);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn approved_retry_dispatches_once_and_consumes() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, approval_id) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    let mut tx = seed.tx().await;
    let (status,): (String,) =
        sqlx::query_as("SELECT status FROM policy.approval WHERE id = $1::text")
            .bind(&approval_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(status, "consumed");
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn concurrent_approved_retries_dispatch_once() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, _) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req.clone()),
        propose_action(&h.deps, &seed.agent, req.clone())
    );
    assert_eq!(a.unwrap().outcome(), Outcome::Allow);
    assert_eq!(b.unwrap().outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn approved_retry_after_new_deny_rule_blocks() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (req, _) = ask(&h, &seed).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    seed.add_deny_rule().await;
    assert_eq!(outcome_of(&h, &seed, &req).await, Outcome::Block);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn non_tool_call_kind_is_blocked() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let mut req = seed.request();
    req.kind = ActionKind::Message as i32;
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.stage, "kind");
    assert_eq!(out.reason, "kind_not_supported");
    seed.cleanup().await;
}

#[tokio::test]
async fn registry_outage_is_unavailable() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    *h.principals.outage.lock().unwrap() = true;
    let err = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}
