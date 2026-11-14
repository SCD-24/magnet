//! `ListWakes` and `CancelWake` over a real mTLS gRPC channel: they name a user's wakes by the
//! user alone, so only the Platform API may call them.
mod common;

use common::grpc::serve;
use common::USER;
use guard_proto::computer::v1::{CancelWakeRequest, ListWakesRequest};
use tonic::Code;

/// A well-formed id of a wake nobody registered.
const WAKE: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn list() -> ListWakesRequest {
    ListWakesRequest {
        user_id: USER.into(),
        agent_id: String::new(),
    }
}

fn cancel() -> CancelWakeRequest {
    CancelWakeRequest {
        user_id: USER.into(),
        wake_id: WAKE.into(),
    }
}

#[tokio::test]
async fn only_the_platform_api_may_list_or_cancel_wakes() {
    let env = serve().await;
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent-worker",
    ] {
        let mut c = env.client(uri);
        let listed = c.list_wakes(list()).await.unwrap_err();
        let cancelled = c.cancel_wake(cancel()).await.unwrap_err();
        for refused in [listed, cancelled] {
            assert_eq!(
                (refused.code(), refused.message()),
                (Code::PermissionDenied, "caller_not_allowed"),
                "{uri}"
            );
        }
    }
    let mut api = env.api();
    let listed = api.list_wakes(list()).await.unwrap().into_inner();
    assert_eq!(listed.wakes, []);
    let missing = api.cancel_wake(cancel()).await.unwrap_err();
    assert_eq!(missing.code(), Code::NotFound, "past the caller check");
}
