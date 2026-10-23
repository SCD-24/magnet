//! The guard's supersede and the runtime's claim of one decision serialize on the decision's
//! advisory lock, over the guard-to-runtime chain. DB-gated on `DATABASE_URL`.
mod chain;
#[path = "../../policy-guard/tests/common/mod.rs"]
mod guard_common;

use std::time::Duration;

use chain::*;
use computer_runtime::clock::Clock;
use computer_runtime::execute::{ActionStore, Claim, Reason};
use guard_proto::guard::v1::GrantMode;

#[test]
fn the_runtime_claim_takes_the_guards_decision_lock() {
    assert_eq!(
        computer_runtime::pg::DECISION_LOCK_SQL,
        policy_guard::store::DECISION_LOCK_SQL
    );
}

/// How long a claim or supersede that must still be blocked on the decision lock gets to finish.
const STILL_WAITING: Duration = Duration::from_millis(300);

#[tokio::test]
async fn a_claim_waits_for_a_supersede_holding_the_decision_lock_and_then_is_expired() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    // A supersede in flight: it holds the decision's lock and has not committed yet.
    let mut supersede = c.seed.tx().await;
    sqlx::query(policy_guard::store::DECISION_LOCK_SQL)
        .bind(&allow.decision_id)
        .execute(&mut *supersede)
        .await
        .unwrap();
    let (store, run) = (c.store.clone(), c.runtime_request(&allow, &req));
    let now = c.clock.now_secs();
    let mut claim = tokio::spawn(async move { store.claim(&run, false, now).await });
    assert!(
        tokio::time::timeout(STILL_WAITING, &mut claim)
            .await
            .is_err(),
        "the claim must wait for the decision lock"
    );
    sqlx::query(
        "UPDATE policy.policy_decision SET superseded_at = clock_timestamp() WHERE id = $1::text",
    )
    .bind(&allow.decision_id)
    .execute(&mut *supersede)
    .await
    .unwrap();
    supersede.commit().await.unwrap();
    assert_eq!(
        claim.await.unwrap().unwrap(),
        Err(Reason::DecisionExpired),
        "the claim sees the superseded_at committed while it waited"
    );
    let err = c.execute(&allow, &req).await.unwrap_err();
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;
}

#[tokio::test]
async fn a_supersede_after_a_committed_claim_supersedes_nothing() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let unclaimed = c.click();
    let free = c.allowed(&unclaimed).await;
    let req = c.click();
    let allow = c.allowed(&req).await;
    let run = c.runtime_request(&allow, &req);
    let claimed = c
        .store
        .claim(&run, false, c.clock.now_secs())
        .await
        .unwrap();
    assert!(matches!(claimed, Ok(Claim::Run(_))));
    let store = &c.guard.deps.store;
    assert!(
        !store
            .supersede_expired_allow(&c.seed.user, &allow.decision_id, 0)
            .await
            .unwrap(),
        "a started claim keeps its decision"
    );
    // The same supersede does take a decision nothing claimed.
    assert!(store
        .supersede_expired_allow(&c.seed.user, &free.decision_id, 0)
        .await
        .unwrap());
    c.cleanup().await;
}

#[tokio::test]
async fn a_supersede_waits_for_a_claim_holding_the_decision_lock() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    // A claim in flight: it holds the decision's lock and has not committed its row yet.
    let mut claim = c.seed.tx().await;
    sqlx::query(computer_runtime::pg::DECISION_LOCK_SQL)
        .bind(&allow.decision_id)
        .execute(&mut *claim)
        .await
        .unwrap();
    let store = c.guard.deps.store.clone();
    let (user, decision) = (c.seed.user.clone(), allow.decision_id.clone());
    let mut supersede =
        tokio::spawn(async move { store.supersede_expired_allow(&user, &decision, 0).await });
    assert!(
        tokio::time::timeout(STILL_WAITING, &mut supersede)
            .await
            .is_err(),
        "the supersede must wait for the decision lock"
    );
    sqlx::query(
        "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status, claim_id) \
         VALUES ($1::text, $2::text, $3::text, 'started', $4::text)",
    )
    .bind(&allow.decision_id)
    .bind(&c.seed.user)
    .bind(&c.seed.agent)
    .bind(guard_common::new_id())
    .execute(&mut *claim)
    .await
    .unwrap();
    claim.commit().await.unwrap();
    assert!(
        !supersede.await.unwrap().unwrap(),
        "the supersede sees the started row committed while it waited"
    );
    c.cleanup().await;
}
