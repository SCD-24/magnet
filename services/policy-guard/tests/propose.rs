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
async fn agent_mismatch_is_permission_denied() {
    let h = Harness::new(lazy_store());
    let seed_req = guard_proto::guard::v1::ActionRequest::default();
    let err = propose_action(&h.deps, "someone-else", seed_req)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
}
