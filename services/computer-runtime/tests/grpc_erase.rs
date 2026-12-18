//! `EraseUserComputers` over a real mTLS gRPC channel: only the Agent Worker may call it, the
//! user id is checked, and it erases the named user's VMs and no other user's.
mod common;

use common::grpc::{ensure, serve, OTHER_AGENT, OTHER_USER};
use common::{AGENT, USER};
use guard_proto::computer::v1::EraseUserComputersRequest;
use tonic::Code;

fn erase(user_id: &str) -> EraseUserComputersRequest {
    EraseUserComputersRequest {
        user_id: user_id.into(),
    }
}

#[tokio::test]
async fn only_the_agent_worker_may_erase_a_users_computers() {
    let env = serve().await;
    env.api().ensure_running(ensure(USER, AGENT)).await.unwrap();

    for uri in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/agent-worker/x",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let err = env
            .client(uri)
            .erase_user_computers(erase(USER))
            .await
            .unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::PermissionDenied, "caller_not_allowed"),
            "{uri}"
        );
    }
    assert_eq!(env.fixture.driver.count("destroy"), 0);
    assert_eq!(env.fixture.store.rows().len(), 1);
}

#[tokio::test]
async fn a_user_id_that_is_not_a_user_is_invalid() {
    let env = serve().await;
    for bad in ["", "not-a-ulid", "00000000000000000000000000"] {
        let err = env
            .worker()
            .erase_user_computers(erase(bad))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument, "{bad:?}");
    }
    assert_eq!(env.fixture.driver.count("destroy"), 0);
}

#[tokio::test]
async fn the_agent_worker_erases_the_named_user_and_leaves_the_other() {
    let env = serve().await;
    env.api().ensure_running(ensure(USER, AGENT)).await.unwrap();
    env.api()
        .ensure_running(ensure(OTHER_USER, OTHER_AGENT))
        .await
        .unwrap();
    assert_eq!(env.fixture.store.rows().len(), 2);
    env.fixture.store.set_erasure_running(USER, true);

    let done = env
        .worker()
        .erase_user_computers(erase(USER))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((done.destroyed, done.remaining), (1, 0));
    let left = env.fixture.store.rows();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].user_id, OTHER_USER);

    let again = env
        .worker()
        .erase_user_computers(erase(USER))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((again.destroyed, again.remaining), (0, 0));
    assert_eq!(env.fixture.driver.count("destroy"), 1);
}

#[tokio::test]
async fn the_cold_tier_down_is_unavailable_and_deletes_nothing() {
    let env = serve().await;
    env.api().ensure_running(ensure(USER, AGENT)).await.unwrap();
    env.fixture.store.set_erasure_running(USER, true);
    env.fixture.driver.fail_cold_tier_on("destroy");

    let err = env
        .worker()
        .erase_user_computers(erase(USER))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "cold_tier_unavailable")
    );
    assert_eq!(env.fixture.store.rows().len(), 1);
    assert_eq!(env.fixture.store.deleted_events(), vec![]);
}

#[tokio::test]
async fn the_agent_worker_is_refused_for_a_user_with_no_running_erasure_request() {
    let env = serve().await;
    env.api().ensure_running(ensure(USER, AGENT)).await.unwrap();
    // Only the other user is being erased: naming USER, even as the agent worker, destroys nothing.
    env.fixture.store.set_erasure_running(OTHER_USER, true);

    let err = env
        .worker()
        .erase_user_computers(erase(USER))
        .await
        .unwrap_err();

    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "erasure_not_running")
    );
    assert_eq!(env.fixture.driver.count("destroy"), 0);
    assert_eq!(env.fixture.store.rows().len(), 1);
    assert_eq!(env.fixture.store.deleted_events(), vec![]);
}
