//! The own-computer side of the `Computer` service over a real mTLS gRPC channel: `GetStatus`'s
//! `own_computer` and `DeleteOwnComputer`.
mod common;

use common::grpc::{ensure, serve, status, update};
use common::{AGENT, USER};
use computer_runtime::config::ETA_COLD_SECS;
use guard_proto::computer::v1::{
    DeleteOwnComputerReason, DeleteOwnComputerRequest, OwnComputer, RestorePath, VmKind, VmState,
};
use tonic::Code;

fn delete_own(reason: DeleteOwnComputerReason) -> DeleteOwnComputerRequest {
    DeleteOwnComputerRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        reason: reason as i32,
    }
}

#[tokio::test]
async fn only_the_platform_api_may_delete_an_own_computer() {
    let env = serve().await;
    for uri in [
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/agent-worker",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let err = env
            .client(uri)
            .delete_own_computer(delete_own(DeleteOwnComputerReason::Unused))
            .await
            .unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::PermissionDenied, "caller_not_allowed"),
            "{uri}"
        );
    }
    let mut api = env.api();
    let err = api
        .delete_own_computer(delete_own(DeleteOwnComputerReason::Unspecified))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let done = api
        .delete_own_computer(delete_own(DeleteOwnComputerReason::Unused))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((done.vm_id.as_str(), done.deleted), ("", false));
    assert_eq!(env.fixture.driver.count("destroy"), 0);
}

/// `own_computer` reports an isolated VM left behind once the agent went back to the shared VM.
#[tokio::test]
async fn get_status_reports_an_own_computer_only_while_placed_on_the_shared_vm() {
    let env = serve().await;
    let mut api = env.api();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let st = api.get_status(status(USER, AGENT)).await.unwrap();
    assert_eq!(st.into_inner().own_computer, None, "no own VM");

    api.update_computer_settings(update(USER, AGENT, (true, false), 0))
        .await
        .unwrap();
    let iso = api
        .ensure_running(ensure(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    let st = api.get_status(status(USER, AGENT)).await.unwrap();
    assert_eq!(st.into_inner().own_computer, None, "placed on its own VM");

    api.update_computer_settings(update(USER, AGENT, (false, false), 1))
        .await
        .unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    let row = env
        .fixture
        .store
        .rows()
        .into_iter()
        .find(|r| r.id == iso.vm_id)
        .unwrap();
    assert_eq!(st.kind, VmKind::Shared as i32);
    assert_eq!(
        st.own_computer,
        Some(OwnComputer {
            vm_id: iso.vm_id,
            state: VmState::Running as i32,
            last_active_at: row.last_active_at,
        })
    );
}

/// A leftover own VM is reported even when the shared VM was never started: `GetStatus`
/// answers OK with the never-started shape (no VM id, no state) and `own_computer`. Once the
/// own VM is gone too, it answers `NOT_FOUND` as before.
#[tokio::test]
async fn get_status_reports_an_own_computer_when_the_shared_vm_was_never_started() {
    let env = serve().await;
    let mut api = env.api();
    api.update_computer_settings(update(USER, AGENT, (true, false), 0))
        .await
        .unwrap();
    let iso = api
        .ensure_running(ensure(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    api.update_computer_settings(update(USER, AGENT, (false, false), 1))
        .await
        .unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (st.vm_id.as_str(), st.state, st.kind, st.version),
        ("", VmState::Unspecified as i32, VmKind::Shared as i32, 0)
    );
    assert_eq!(
        (st.restore_path, st.eta_seconds, st.shared_enabled),
        (RestorePath::Cold as i32, ETA_COLD_SECS, true)
    );
    assert_eq!(st.own_computer.map(|o| o.vm_id), Some(iso.vm_id));

    api.delete_own_computer(delete_own(DeleteOwnComputerReason::Unused))
        .await
        .unwrap();
    let gone = api.get_status(status(USER, AGENT)).await.unwrap_err();
    assert_eq!(gone.code(), Code::NotFound);
}
