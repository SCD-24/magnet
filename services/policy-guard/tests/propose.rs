//! `ProposeAction` integration tests (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use common::{connect, lazy_store, Harness, Seed};
use guard_proto::guard::v1::Outcome;
use policy_guard::api::propose_action;
use policy_guard::store::Store;

#[tokio::test]
async fn allow_dispatches_once_and_replay_does_not() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.request();
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(first.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    let again = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

/// Proposes the default request and returns the request the executor received.
async fn dispatched(read: bool) -> Option<(guard_proto::guard::v1::ExecuteRequest, Vec<u8>)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.risk.read.store(read, std::sync::atomic::Ordering::SeqCst);
    let req = seed.request();
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    let sent = h.exec.last.lock().unwrap().clone().unwrap();
    seed.cleanup().await;
    Some((sent, req.arguments))
}

#[tokio::test]
async fn dispatch_carries_bound_method_and_unchanged_arguments() {
    for (read, method) in [(false, "POST"), (true, "GET")] {
        let Some((sent, args)) = dispatched(read).await else {
            return;
        };
        assert_eq!(sent.method, method);
        assert_eq!(sent.arguments, args);
    }
}

#[tokio::test]
async fn same_request_id_different_args_rejected() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.request();
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    let mut other = req;
    other.arguments = br#"{"to":"x@y.z"}"#.to_vec();
    let err = propose_action(&h.deps, &seed.agent, other)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    seed.cleanup().await;
}

#[tokio::test]
async fn concurrent_reuse_with_different_args_fails_precondition() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.request();
    let mut other = req.clone();
    other.arguments = br#"{"to":"x@y.z"}"#.to_vec();
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req),
        propose_action(&h.deps, &seed.agent, other)
    );
    let codes = [a.as_ref().err(), b.as_ref().err()];
    assert_eq!(codes.iter().flatten().count(), 1);
    let err = codes.into_iter().flatten().next().unwrap();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn definition_mismatch_block_is_persisted() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let mut req = seed.request();
    req.definition_version = "99".into();
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "definition_version_mismatch");
    assert_ne!(out.decision_id, "");
    let mut tx = seed.tx().await;
    let (n,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM policy.policy_decision WHERE request_id = $1::text \
         AND outcome = 'block'",
    )
    .bind(&req.request_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(n, 1);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn agent_mismatch_is_permission_denied() {
    let h = Harness::new(lazy_store());
    let seed_req = guard_proto::guard::v1::ActionRequest::default();
    let err = propose_action(&h.deps, "someone-else", seed_req)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
}
