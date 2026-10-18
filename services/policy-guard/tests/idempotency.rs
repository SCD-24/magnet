//! `ProposeAction` idempotency on (`task_id`, `request_id`) for computer actions: replay, supersede
//! of an expired never-executed ALLOW, and the approval a superseded ALLOW consumed.
//! DB-gated on `DATABASE_URL`, fake clients.
mod common;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::store::Store;

async fn setup(mode: GrantMode) -> Option<(Seed, Harness, ActionRequest)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".into(), mode));
    let mut req = seed.request();
    req.tool_ref = "computer@1:click".into();
    req.arguments = br#"{"x":1,"y":2}"#.to_vec();
    Some((seed, h, req))
}

async fn age_decisions(seed: &Seed, request_id: &str, secs: f64) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "UPDATE policy.policy_decision SET decided_at = decided_at - make_interval(secs => $1) \
         WHERE request_id = $2::text",
    )
    .bind(secs)
    .bind(request_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn mark_executed(seed: &Seed, decision_id: &str) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status) \
         VALUES ($1::text, $2::text, $3::text, 'executed')",
    )
    .bind(decision_id)
    .bind(&seed.user)
    .bind(&seed.agent)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// (all allow rows, live allow rows) for the request.
async fn allows(seed: &Seed, request_id: &str) -> (i64, i64) {
    let mut tx = seed.tx().await;
    let row: (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE superseded_at IS NULL) \
         FROM policy.policy_decision WHERE request_id = $1::text AND outcome = 'allow'",
    )
    .bind(request_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    row
}

async fn cleanup(seed: &Seed) {
    let mut tx = seed.tx().await;
    sqlx::query("DELETE FROM computer.action_execution")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    seed.cleanup().await;
}

#[tokio::test]
async fn unexpired_allow_is_replayed_without_a_new_row() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    let again = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert_eq!(again.decision_id, first.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (1, 1));
    cleanup(&seed).await;
}

#[tokio::test]
async fn expired_never_executed_allow_is_superseded_under_the_same_request_id() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    age_decisions(&seed, &req.request_id, 120.0).await;
    let fresh = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(fresh.outcome(), Outcome::Allow);
    assert_ne!(fresh.decision_id, first.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    // The fresh decision is the live one from now on.
    let replay = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(replay.decision_id, fresh.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    cleanup(&seed).await;
}

#[tokio::test]
async fn expired_but_executed_allow_is_replayed_not_superseded() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    mark_executed(&seed, &first.decision_id).await;
    age_decisions(&seed, &req.request_id, 120.0).await;
    let again = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert_eq!(again.decision_id, first.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (1, 1));
    cleanup(&seed).await;
}

#[tokio::test]
async fn concurrent_retries_after_expiry_share_one_fresh_decision() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    age_decisions(&seed, &req.request_id, 120.0).await;
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req.clone()),
        propose_action(&h.deps, &seed.agent, req.clone())
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.outcome(), Outcome::Allow);
    assert_eq!(a.decision_id, b.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    cleanup(&seed).await;
}

#[tokio::test]
async fn different_action_under_the_same_request_id_is_a_conflict_even_after_expiry() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    age_decisions(&seed, &req.request_id, 120.0).await;
    let mut other = req.clone();
    other.arguments = br#"{"x":9,"y":9}"#.to_vec();
    let err = propose_action(&h.deps, &seed.agent, other)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    assert_eq!(err.message(), "request_id_conflict");
    assert_eq!(allows(&seed, &req.request_id).await, (1, 1));
    cleanup(&seed).await;
}

#[tokio::test]
async fn approval_consumed_by_the_superseded_allow_carries_over() {
    let Some((seed, h, req)) = setup(GrantMode::Approve).await else {
        return;
    };
    let asked = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(asked.outcome(), Outcome::Ask);
    seed.set_approval_status(&req.request_id, "approved").await;
    let allowed = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(allowed.outcome(), Outcome::Allow);
    age_decisions(&seed, &req.request_id, 120.0).await;
    let fresh = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(fresh.outcome(), Outcome::Allow);
    assert_ne!(fresh.decision_id, allowed.decision_id);
    assert_eq!(seed.count_rows("policy.approval").await, 1);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    cleanup(&seed).await;
}
