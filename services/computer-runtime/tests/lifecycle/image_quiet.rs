//! The idle loop moves at most `IMAGE_MOVES_PER_TICK` quiet RUNNING VMs onto the target image per
//! scan, and never one with an open live view: a VM skipped by its checks does not use up a move.

use std::time::Duration;

use computer_runtime::api::ComputerService;
use computer_runtime::config::IdleTimers;
use computer_runtime::lifecycle::{IMAGE_MOVES_PER_TICK, IMAGE_MOVE_QUIET_SECS};
use computer_runtime::store::VmRow;
use guard_proto::computer::v1::OpenStreamRequest;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

use crate::common::{grpc, shared, Fixture, AGENT, IMAGE, USER};
use crate::image::{retargeted, TARGET};

/// Users other than `USER`, each with a shared VM.
const USERS: [&str; 7] = [
    "01ARZ3NDEKTSV4RRFFQ69G5FD0",
    "01ARZ3NDEKTSV4RRFFQ69G5FD1",
    "01ARZ3NDEKTSV4RRFFQ69G5FD2",
    "01ARZ3NDEKTSV4RRFFQ69G5FD3",
    "01ARZ3NDEKTSV4RRFFQ69G5FD4",
    "01ARZ3NDEKTSV4RRFFQ69G5FD5",
    "01ARZ3NDEKTSV4RRFFQ69G5FD6",
];

/// Starts the shared VM of each of `users` on [`IMAGE`].
async fn start_on_old_image(f: &Fixture, users: &[&str]) {
    for user in users {
        f.lifecycle.ensure_running(&shared(user)).await.unwrap();
    }
}

fn row_of_user(f: &Fixture, user: &str) -> VmRow {
    f.store
        .rows()
        .into_iter()
        .find(|r| r.user_id == user)
        .unwrap()
}

#[tokio::test]
async fn one_scan_moves_at_most_the_cap_and_the_next_scan_moves_the_rest() {
    let f = Fixture::new();
    start_on_old_image(&f, &USERS).await;
    let target = retargeted(&f);
    let timers = IdleTimers::default();
    f.clock.advance(IMAGE_MOVE_QUIET_SECS);

    assert_eq!(IMAGE_MOVES_PER_TICK, 5);
    assert_eq!(target.idle_tick(&timers).await, IMAGE_MOVES_PER_TICK);
    assert_eq!(f.driver.count("reset"), IMAGE_MOVES_PER_TICK);
    assert_eq!(
        target.idle_tick(&timers).await,
        USERS.len() - IMAGE_MOVES_PER_TICK
    );
    assert_eq!(f.driver.count("reset"), USERS.len());
    assert!(f.store.rows().iter().all(|r| r.image_version == TARGET));
}

#[tokio::test]
async fn a_vm_with_an_open_live_view_is_not_moved_and_does_not_use_up_a_move() {
    let f = Fixture::new();
    start_on_old_image(&f, &[USER]).await;
    let target = retargeted(&f);
    let env = grpc::spawn(ComputerService::new(target.clone()), ()).await;
    let (tx, rx) = mpsc::channel(4);
    tx.send(OpenStreamRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        ..OpenStreamRequest::default()
    })
    .await
    .unwrap();
    let mut view = env
        .client("spiffe://magnet.local/platform-api")
        .open_stream(ReceiverStream::new(rx))
        .await
        .unwrap()
        .into_inner();
    view.message().await.unwrap().unwrap();
    // The viewed VM is the oldest idle one, so it is the first the scan considers.
    f.clock.advance(1);
    start_on_old_image(&f, &USERS[..IMAGE_MOVES_PER_TICK]).await;
    let timers = IdleTimers::default();
    f.clock.advance(IMAGE_MOVE_QUIET_SECS);

    assert_eq!(target.idle_tick(&timers).await, IMAGE_MOVES_PER_TICK);
    assert_eq!(row_of_user(&f, USER).image_version, IMAGE, "viewed");

    drop(tx);
    let end = tokio::time::timeout(Duration::from_secs(2), view.message()).await;
    assert!(matches!(end, Ok(Ok(None))), "stream must end: {end:?}");
    assert_eq!(target.idle_tick(&timers).await, 1);
    assert_eq!(row_of_user(&f, USER).image_version, TARGET);
}
