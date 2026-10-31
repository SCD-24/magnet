//! `ProposeAction` idempotency on (`task_id`, `request_id`) for computer actions: replay, supersede
//! of an expired never-executed or released ALLOW, its lock against the Computer Runtime's claim,
//! and the approval a superseded ALLOW consumed.
//! DB-gated on `DATABASE_URL`, fake clients.
mod common;

use std::time::Duration;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::store::{Store, DECISION_LOCK_SQL};

/// Decision TTL the supersede is called with directly (the decisions are aged past it).
const TTL_SECS: i64 = 60;
/// How long the supersede must still be waiting on the held lock.
const STILL_WAITING: Duration = Duration::from_millis(300);

async fn setup(mode: GrantMode) -> Option<(Seed, Harness, ActionRequest)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".into(), mode));
    let req = seed.computer_request();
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

async fn insert_execution(
    tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
    seed: &Seed,
    decision_id: &str,
    status: &str,
) {
    sqlx::query(
        "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status) \
         VALUES ($1::text, $2::text, $3::text, $4)",
    )
    .bind(decision_id)
    .bind(&seed.user)
    .bind(&seed.agent)
    .bind(status)
    .execute(&mut **tx)
    .await
    .unwrap();
}

async fn record_execution(seed: &Seed, decision_id: &str, status: &str) {
    let mut tx = seed.tx().await;
    insert_execution(&mut tx, seed, decision_id, status).await;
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
    // A computer action is never dispatched, so its replay is not flagged.
    assert!(!again.replayed);
    assert_eq!(allows(&seed, &req.request_id).await, (1, 1));
    seed.cleanup_with_executions().await;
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
    // A fresh decision is not a replay, even when it supersedes an earlier one.
    assert!(!fresh.replayed);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    // The fresh decision is the live one from now on.
    let replay = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(replay.decision_id, fresh.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn expired_released_allow_is_superseded_under_the_same_request_id() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    record_execution(&seed, &first.decision_id, "released").await;
    age_decisions(&seed, &req.request_id, 120.0).await;
    let fresh = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(fresh.outcome(), Outcome::Allow);
    assert_ne!(fresh.decision_id, first.decision_id);
    assert_eq!(allows(&seed, &req.request_id).await, (2, 1));
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn expired_but_executed_allow_is_replayed_not_superseded() {
    for status in ["started", "executed", "failed"] {
        let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
            return;
        };
        let first = propose_action(&h.deps, &seed.agent, req.clone())
            .await
            .unwrap();
        record_execution(&seed, &first.decision_id, status).await;
        age_decisions(&seed, &req.request_id, 120.0).await;
        let again = propose_action(&h.deps, &seed.agent, req.clone())
            .await
            .unwrap();
        assert_eq!(again.outcome(), Outcome::Allow, "{status}");
        assert_eq!(again.decision_id, first.decision_id, "{status}");
        assert_eq!(allows(&seed, &req.request_id).await, (1, 1), "{status}");
        seed.cleanup_with_executions().await;
    }
}

#[tokio::test]
async fn supersede_waits_for_the_claim_lock_and_sees_the_claimed_execution() {
    let Some((seed, h, req)) = setup(GrantMode::Allow).await else {
        return;
    };
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    age_decisions(&seed, &req.request_id, 120.0).await;
    // The Computer Runtime's claim: the decision's lock, then the execution row.
    let mut claim = seed.tx().await;
    sqlx::query(DECISION_LOCK_SQL)
        .bind(&first.decision_id)
        .execute(&mut *claim)
        .await
        .unwrap();
    let store = Store::from_pool(seed.pool.clone());
    let (user, decision) = (seed.user.clone(), first.decision_id.clone());
    let mut supersede = tokio::spawn(async move {
        store
            .supersede_expired_allow(&user, &decision, TTL_SECS)
            .await
    });
    assert!(
        tokio::time::timeout(STILL_WAITING, &mut supersede)
            .await
            .is_err(),
        "supersede must wait for the claim's lock"
    );
    insert_execution(&mut claim, &seed, &first.decision_id, "started").await;
    claim.commit().await.unwrap();
    assert!(!supersede.await.unwrap().unwrap());
    assert_eq!(allows(&seed, &req.request_id).await, (1, 1));
    seed.cleanup_with_executions().await;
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
    seed.cleanup_with_executions().await;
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
    seed.cleanup_with_executions().await;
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
    seed.cleanup_with_executions().await;
}
