//! Released and finished action executions against Postgres: a released decision is claimed
//! again like a fresh one, and ending an execution twice appends nothing.

use computer_runtime::clock::Clock;
use computer_runtime::execute::{ActionRequest, ActionStore, Claim, Reason};
use computer_runtime::pg::PgStore;

use crate::actions::{action_events, click, execution_status, seed_decision, summary};
use crate::common::pg::{env, seed, vms_undisturbed};

/// Claims `req` at `at`; the claim id of the run it must start.
async fn claimed(store: &PgStore, req: &ActionRequest, at: i64) -> String {
    match store.claim(req, false, at).await.unwrap() {
        Ok(Claim::Run(id)) => id,
        other => panic!("expected a run, got {other:?}"),
    }
}

#[tokio::test]
async fn a_released_decision_is_claimed_again_and_runs_once() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let now = e.clock.now_secs();
    let id = claimed(&e.store, &req, now).await;
    e.store.release(&req, &id, now).await.unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("released")
    );
    e.lifecycle.execute_action(&req, &click()).await.unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("executed")
    );
    // Released only while started: an executed row stays executed and appends nothing.
    e.store.release(&req, &id, now).await.unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("executed")
    );
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [
            (
                "computer.action_refused".to_string(),
                Some("execution_retryable".to_string())
            ),
            ("computer.action_executed".to_string(), None),
        ]
    );
}

#[tokio::test]
async fn concurrent_claims_of_a_released_decision_have_one_winner() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let now = e.clock.now_secs();
    let id = claimed(&e.store, &req, now).await;
    e.store.release(&req, &id, now).await.unwrap();
    let mut tasks = Vec::new();
    for _ in 0..6 {
        let (s, r) = (e.store.clone(), req.clone());
        tasks.push(tokio::spawn(async move { s.claim(&r, false, now).await }));
    }
    let mut verdicts = Vec::new();
    for t in tasks {
        verdicts.push(t.await.unwrap().unwrap());
    }
    let won = verdicts
        .iter()
        .filter(|v| matches!(v, Ok(Claim::Run(_))))
        .count();
    let lost = verdicts
        .iter()
        .filter(|v| **v == Err(Reason::DecisionUsed))
        .count();
    assert_eq!((won, lost), (1, 5));
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("started")
    );
}

#[tokio::test]
async fn finishing_an_ended_execution_again_appends_nothing() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let now = e.clock.now_secs();
    let id = claimed(&e.store, &req, now).await;
    e.store
        .finish(&req, &id, true, None, &summary(), now)
        .await
        .unwrap();
    // A retry after a commit whose reply was lost, with either outcome.
    e.store
        .finish(&req, &id, true, None, &summary(), now)
        .await
        .unwrap();
    e.store
        .finish(&req, &id, false, None, &summary(), now)
        .await
        .unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("executed")
    );
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [("computer.action_executed".to_string(), None)]
    );
}

#[tokio::test]
async fn a_released_decision_is_judged_like_a_fresh_one_not_as_used() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let now = e.clock.now_secs();
    let id = claimed(&e.store, &req, now).await;
    e.store.release(&req, &id, now).await.unwrap();
    // Released holds nothing: there is nothing to replay, and under an expired token it is
    // expired.
    assert_eq!(e.store.executed(&req).await.unwrap(), None);
    let later = now + 61;
    let expired = ActionRequest {
        token_expired: true,
        ..req.clone()
    };
    assert_eq!(
        e.store.claim(&expired, false, later).await.unwrap(),
        Err(Reason::DecisionExpired)
    );
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("released")
    );
    // Under a token unexpired on arrival, the same request claims it again.
    assert!(matches!(
        e.store.claim(&req, false, later).await.unwrap(),
        Ok(Claim::Run(_))
    ));
    assert_eq!(
        e.store.claim(&expired, false, later).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
    let reasons: Vec<_> = action_events(&e.admin, &user, &agent)
        .await
        .into_iter()
        .map(|(_, r)| r.unwrap())
        .collect();
    assert_eq!(
        reasons,
        ["execution_retryable", "decision_expired", "decision_used"]
    );
}

#[tokio::test]
async fn a_stale_release_or_finish_cannot_end_a_later_claim() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let req = seed_decision(&e, &user, &agent, "allow", 0).await;
    let now = e.clock.now_secs();
    let first = claimed(&e.store, &req, now).await;
    e.store.release(&req, &first, now).await.unwrap();
    let second = claimed(&e.store, &req, now).await;
    assert_ne!(first, second);
    // The first claim's release and finish, retried after their replies were lost.
    e.store.release(&req, &first, now).await.unwrap();
    e.store
        .finish(&req, &first, true, None, &summary(), now)
        .await
        .unwrap();
    e.store
        .finish(&req, &first, false, None, &summary(), now)
        .await
        .unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("started")
    );
    assert_eq!(e.store.executed(&req).await.unwrap(), None);
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [(
            "computer.action_refused".to_string(),
            Some("execution_retryable".to_string())
        )]
    );
    e.store
        .finish(&req, &second, true, None, &summary(), now)
        .await
        .unwrap();
    assert_eq!(
        execution_status(&e.admin, &user, &req.decision_id)
            .await
            .as_deref(),
        Some("executed")
    );
    assert_eq!(
        action_events(&e.admin, &user, &agent).await,
        [
            (
                "computer.action_refused".to_string(),
                Some("execution_retryable".to_string())
            ),
            ("computer.action_executed".to_string(), None),
        ]
    );
}
