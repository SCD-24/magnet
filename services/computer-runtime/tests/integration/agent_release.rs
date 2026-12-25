use super::common;

use std::sync::Arc;

use common::{shared, Fixture, AGENT, IMAGE, T0, USER};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::{DeleteReason, VmState};
use computer_runtime::store::{Pending, VmOp, VmStore};

const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
const CLAIM_SECS: i64 = 60;

async fn with_desktops() -> (Fixture, Arc<FakeDesktopDriver>) {
    let mut f = Fixture::new();
    f.store.add_agent(USER, OTHER_AGENT);
    let desktops = Arc::new(FakeDesktopDriver::new());
    f.lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            IMAGE.into(),
        )
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone()),
    );
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    for agent in [AGENT, OTHER_AGENT] {
        f.lifecycle
            .ensure_desktop(&shared(USER), agent)
            .await
            .unwrap();
        f.store.add_control_lock(USER, agent);
    }
    (f, desktops)
}

async fn set_state(f: &Fixture, to: VmState) {
    let vm = f.store.get(&shared(USER)).await.unwrap().unwrap();
    let moved = f.store.transition(&vm, to, "test", T0, false, None);
    moved.await.unwrap().unwrap();
}

async fn delete_agent(f: &Fixture) {
    f.lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::AgentDeleted)
        .await
        .unwrap();
}

async fn assert_reconcile_releases_the_desktop(f: &Fixture, desktops: &FakeDesktopDriver) {
    let stopped = stops(desktops, AGENT);
    f.store.remove_agent(USER, AGENT);
    assert_eq!(f.lifecycle.reconcile_orphans().await, 1);
    assert_eq!(stops(desktops, AGENT), stopped + 1);
    assert_eq!(desktop_agents(f), vec![OTHER_AGENT]);
}

fn desktop_agents(f: &Fixture) -> Vec<String> {
    f.store.desktops().into_iter().map(|d| d.agent_id).collect()
}

fn lock_agents(f: &Fixture) -> Vec<String> {
    f.store
        .control_locks()
        .into_iter()
        .map(|(_, a)| a)
        .collect()
}

fn stops(desktops: &FakeDesktopDriver, agent: &str) -> usize {
    let calls = desktops.calls().into_iter();
    calls
        .filter(|c| c.op == "stop" && c.agent_id == agent)
        .count()
}

#[tokio::test]
async fn agent_deleted_stops_and_releases_the_shared_desktop_and_lock_once() {
    let (f, desktops) = with_desktops().await;
    for _ in 0..2 {
        let deleted = f
            .lifecycle
            .delete_own_computer(USER, AGENT, DeleteReason::AgentDeleted)
            .await;
        assert_eq!(deleted.unwrap(), None);
    }
    assert_eq!(stops(&desktops, AGENT), 1, "a second delete finds nothing");
    assert_eq!(desktop_agents(&f), vec![OTHER_AGENT]);
    assert_eq!(lock_agents(&f), vec![OTHER_AGENT]);
    assert_eq!(stops(&desktops, OTHER_AGENT), 0);

    let next = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
    f.store.add_agent(USER, next);
    let (row, _) = f
        .lifecycle
        .ensure_desktop(&shared(USER), next)
        .await
        .unwrap();
    assert_eq!(row.display, 1);
}

#[tokio::test]
async fn a_sleeping_shared_vm_keeps_the_desktop_row_until_it_runs_and_the_desktop_stops() {
    for state in [VmState::Paused, VmState::Hibernated, VmState::Archived] {
        let (f, desktops) = with_desktops().await;
        set_state(&f, state).await;
        delete_agent(&f).await;
        assert_eq!(stops(&desktops, AGENT), 0, "{state}");
        assert_eq!(desktop_agents(&f), vec![AGENT, OTHER_AGENT], "{state}");
        assert_eq!(lock_agents(&f), vec![OTHER_AGENT], "{state}");

        set_state(&f, VmState::Running).await;
        assert_reconcile_releases_the_desktop(&f, &desktops).await;
    }
}

#[tokio::test]
async fn a_claimed_running_vm_keeps_the_desktop_row_until_the_claim_ends() {
    let (f, desktops) = with_desktops().await;
    let vm = f.store.get(&shared(USER)).await.unwrap().unwrap();
    let claim = Pending {
        op: VmOp::Pause,
        until: T0 + CLAIM_SECS,
    };
    f.store.claim(&vm, Some(claim)).await.unwrap().unwrap();
    delete_agent(&f).await;
    assert_eq!(stops(&desktops, AGENT), 0);
    assert_eq!(desktop_agents(&f), vec![AGENT, OTHER_AGENT]);
    assert_eq!(lock_agents(&f), vec![OTHER_AGENT]);

    f.clock.advance(CLAIM_SECS);
    assert_reconcile_releases_the_desktop(&f, &desktops).await;
}

#[tokio::test]
async fn a_failed_guest_stop_keeps_the_desktop_row_and_the_delete_succeeds() {
    let (f, desktops) = with_desktops().await;
    desktops.fail_on("stop");
    delete_agent(&f).await;
    assert_eq!(desktop_agents(&f), vec![AGENT, OTHER_AGENT]);
    assert_eq!(lock_agents(&f), vec![OTHER_AGENT]);

    desktops.succeed_on("stop");
    assert_reconcile_releases_the_desktop(&f, &desktops).await;
}

#[tokio::test]
async fn an_unused_delete_keeps_the_agents_shared_desktop_and_lock() {
    let (f, desktops) = with_desktops().await;
    f.lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::Unused)
        .await
        .unwrap();
    assert_eq!(stops(&desktops, AGENT), 0);
    assert_eq!(desktop_agents(&f), vec![AGENT, OTHER_AGENT]);
    assert_eq!(lock_agents(&f), vec![AGENT, OTHER_AGENT]);
}

#[tokio::test]
async fn the_reconcile_releases_only_purged_agents_rows_and_then_finds_nothing() {
    let (f, desktops) = with_desktops().await;
    let gone = "01ARZ3NDEKTSV4RRFFQ69G5FB2";
    f.store.add_control_lock(USER, gone);
    f.store.remove_agent(USER, AGENT);

    assert_eq!(f.lifecycle.reconcile_orphans().await, 3);
    assert_eq!(stops(&desktops, AGENT), 1);
    assert_eq!(desktop_agents(&f), vec![OTHER_AGENT]);
    assert_eq!(lock_agents(&f), vec![OTHER_AGENT]);

    assert_eq!(f.lifecycle.reconcile_orphans().await, 0);
    assert_eq!(stops(&desktops, AGENT), 1);
}

const FOLDER_BATCH: usize = 500;

fn add_files(f: &Fixture, n: usize) {
    for i in 0..n {
        let path = format!("agents/{AGENT}/f{i}.txt");
        f.store
            .add_folder_file(USER, &path, &format!("{USER}/key{i:05}"));
    }
}

#[tokio::test]
async fn a_failed_folder_release_fails_the_delete_and_a_retry_finishes_it() {
    let (f, desktops) = with_desktops().await;
    add_files(&f, FOLDER_BATCH + 3);
    f.store.fail_folder_release_after(Some(1));
    let failed = f
        .lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::AgentDeleted)
        .await
        .unwrap_err();
    assert_eq!(failed.code(), tonic::Code::Unavailable);
    assert_eq!(failed.message(), "agent_folder_release_failed");
    assert_eq!(f.store.folder_paths(USER).len(), 3);
    assert_eq!(f.store.folder_releases(USER).len(), FOLDER_BATCH);
    assert_eq!(
        desktop_agents(&f),
        vec![AGENT, OTHER_AGENT],
        "nothing after the failure ran"
    );
    assert_eq!(stops(&desktops, AGENT), 0);

    f.store.fail_folder_release_after(None);
    delete_agent(&f).await;
    assert_eq!(f.store.folder_paths(USER), Vec::<String>::new());
    assert_eq!(f.store.folder_releases(USER).len(), FOLDER_BATCH + 3);
    assert_eq!(desktop_agents(&f), vec![OTHER_AGENT]);
}

#[tokio::test]
async fn unused_leaves_the_folder_alone_and_agent_deleted_leaves_other_folders() {
    let (f, _desktops) = with_desktops().await;
    add_files(&f, 2);
    f.store.add_folder_file(
        USER,
        &format!("agents/{OTHER_AGENT}/keep.txt"),
        &format!("{USER}/k"),
    );
    f.store
        .add_folder_file(USER, "root.txt", &format!("{USER}/r"));
    f.lifecycle
        .delete_own_computer(USER, AGENT, DeleteReason::Unused)
        .await
        .unwrap();
    assert_eq!(f.store.folder_paths(USER).len(), 4);
    delete_agent(&f).await;
    assert_eq!(
        f.store.folder_paths(USER),
        vec![
            format!("agents/{OTHER_AGENT}/keep.txt"),
            "root.txt".to_string()
        ]
    );
    let events = f.store.folder_events();
    assert_eq!(events.len(), 1);
    assert_eq!((events[0].2.files, events[0].2.keys), (2, 2));
}

#[tokio::test]
async fn the_reconcile_releases_a_purged_agents_late_folder_and_keeps_an_existing_agents() {
    let (f, _desktops) = with_desktops().await;
    delete_agent(&f).await;
    add_files(&f, 2);
    f.store.add_folder_file(
        USER,
        &format!("agents/{OTHER_AGENT}/keep.txt"),
        &format!("{USER}/k"),
    );
    f.lifecycle.reconcile_orphans().await;
    assert_eq!(f.store.folder_paths(USER).len(), 3, "AGENT still exists");

    f.store.remove_agent(USER, AGENT);
    assert!(f.lifecycle.reconcile_orphans().await >= 2);
    assert_eq!(
        f.store.folder_paths(USER),
        vec![format!("agents/{OTHER_AGENT}/keep.txt")]
    );
    assert_eq!(f.store.folder_releases(USER).len(), 2);
}

#[tokio::test]
async fn the_reconcile_releases_a_purged_rooms_folder_and_keeps_live_rooms() {
    const LIVE_ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB8";
    const GONE_ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB9";
    let (f, _desktops) = with_desktops().await;
    f.store.add_room(USER, LIVE_ROOM);
    f.store.add_room(USER, GONE_ROOM);
    f.store.add_folder_file(
        USER,
        &format!("rooms/{LIVE_ROOM}/decisions/keep.md"),
        &format!("{USER}/rk1"),
    );
    f.store.add_folder_file(
        USER,
        &format!("rooms/{GONE_ROOM}/work/a.md"),
        &format!("{USER}/rk2"),
    );
    f.store.add_folder_file(
        USER,
        &format!("rooms/{GONE_ROOM}/work/b.md"),
        &format!("{USER}/rk3"),
    );

    assert_eq!(f.lifecycle.reconcile_orphans().await, 0);
    f.store.remove_room(USER, GONE_ROOM);
    assert_eq!(f.lifecycle.reconcile_orphans().await, 2);
    assert_eq!(
        f.store.folder_paths(USER),
        vec![format!("rooms/{LIVE_ROOM}/decisions/keep.md")]
    );
    assert_eq!(f.store.room_folder_events().len(), 1);
    assert_eq!(f.store.room_folder_events()[0].2.files, 2);
}

#[tokio::test]
async fn reconcile_expired_tmp_removes_only_stale_tmp_files() {
    const ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB9";
    let (f, _desktops) = with_desktops().await;
    let ttl = 7 * 24 * 60 * 60;
    let stale = T0 - ttl - 10;
    let fresh = T0 - 60;

    f.store.add_folder_file_at(
        USER,
        &format!("agents/{AGENT}/tmp/old.md"),
        &format!("{USER}/t1"),
        stale,
    );
    f.store.add_folder_file_at(
        USER,
        &format!("rooms/{ROOM}/tmp/pr-1/draft.md"),
        &format!("{USER}/t2"),
        stale,
    );
    f.store.add_folder_file_at(
        USER,
        &format!("agents/{AGENT}/tmp/fresh.md"),
        &format!("{USER}/t3"),
        fresh,
    );
    f.store.add_folder_file_at(
        USER,
        &format!("rooms/{ROOM}/decisions/arch.md"),
        &format!("{USER}/t4"),
        stale,
    );

    assert_eq!(f.lifecycle.reconcile_expired_tmp(0).await, 0);
    assert_eq!(f.lifecycle.reconcile_expired_tmp(ttl).await, 2);
    assert_eq!(
        f.store.folder_paths(USER),
        vec![
            format!("agents/{AGENT}/tmp/fresh.md"),
            format!("rooms/{ROOM}/decisions/arch.md"),
        ]
    );
    assert_eq!(f.store.tmp_expired_events().len(), 1);
    assert_eq!(f.store.tmp_expired_events()[0].1.files, 2);
}
