//! Desktop reporting: `computer.desktop` rows follow the desktops the VM daemon runs.
mod common;

use std::sync::Arc;

use common::{isolated, shared, Fixture, AGENT, USER};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::settings::Change;
use computer_runtime::store::DesktopState;
use tonic::Code;

const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";

/// A fixture whose lifecycle uses a recording desktop driver.
fn with_desktops() -> (Fixture, Arc<FakeDesktopDriver>) {
    let mut f = Fixture::new();
    f.store.add_agent(USER, OTHER_AGENT);
    let desktops = Arc::new(FakeDesktopDriver::new());
    f.lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            common::IMAGE.into(),
        )
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone()),
    );
    (f, desktops)
}

/// Desktops brought up on one RUNNING VM keep its guest's daemon channel; a pause and the wake
/// after it each forget the guest before the next desktop is brought up.
#[tokio::test]
async fn desktops_on_a_running_vm_forget_nothing_until_it_sleeps() {
    let (f, desktops) = with_desktops();
    let key = shared(USER);
    f.lifecycle.ensure_running(&key).await.unwrap();
    for _ in 0..2 {
        f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    }
    assert_eq!(desktops.forgotten().len(), 1, "only the start");

    f.lifecycle.sleep(&key).await.unwrap();
    f.lifecycle.ensure_running(&key).await.unwrap();
    f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    assert_eq!(desktops.forgotten().len(), 3, "the pause and the resume");
}

async fn save_shared(f: &Fixture, shared_enabled: bool, expected_version: i32) {
    f.lifecycle
        .update_settings(
            USER,
            AGENT,
            &Change {
                isolated: true,
                shared_enabled,
                expected_version,
                ..Change::default()
            },
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn an_isolated_desktop_mounts_shared_only_while_the_setting_is_on() {
    let (f, desktops) = with_desktops();
    let key = isolated(USER, AGENT);
    let mounts = || {
        desktops
            .calls()
            .iter()
            .map(|c| c.shared_enabled)
            .collect::<Vec<_>>()
    };

    // No settings row: off, and the VM row stays untouched.
    f.lifecycle.ensure_running(&key).await.unwrap();
    let v0 = f.store.rows()[0].version;
    f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    assert_eq!(mounts(), vec![false]);
    assert_eq!(f.store.rows()[0].version, v0);

    // Turned on while running: the next ensure_desktop mounts it and bumps vm.version.
    save_shared(&f, true, 0).await;
    f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    assert_eq!(mounts(), vec![false, true]);
    let row = f.store.rows()[0].clone();
    assert!(row.shared_enabled);
    assert_eq!(row.version, v0 + 1);

    // Turned off again, without any EnsureRunning.
    save_shared(&f, false, 1).await;
    f.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    assert_eq!(mounts(), vec![false, true, false]);
    let row = f.store.rows()[0].clone();
    assert!(!row.shared_enabled);
    assert_eq!(row.version, v0 + 2);
    assert!(!f.lifecycle.shared_access(&row, AGENT).await.unwrap());
}

#[tokio::test]
async fn a_shared_vm_desktop_always_has_shared() {
    let (f, desktops) = with_desktops();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle
        .ensure_desktop(&shared(USER), AGENT)
        .await
        .unwrap();
    assert!(desktops.calls()[0].shared_enabled);
    let row = f.store.rows()[0].clone();
    assert!(
        !row.shared_enabled,
        "the column is only kept for isolated VMs"
    );
    assert!(f.lifecycle.shared_access(&row, AGENT).await.unwrap());
}

#[tokio::test]
async fn ensure_desktop_records_an_active_row_and_starts_the_desktop() {
    let (f, desktops) = with_desktops();
    let vm = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    let (row, handle) = f
        .lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap();
    assert_eq!((row.vm_id.as_str(), row.display), (vm.id.as_str(), 1));
    assert_eq!(row.state, DesktopState::Active);
    assert_eq!(
        handle.vnc_socket,
        format!("/run/magnet/agent-{}/vnc.sock", AGENT.to_lowercase())
    );
    let calls = desktops.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        (calls[0].op, calls[0].display, calls[0].shared_enabled),
        ("ensure", 1, false)
    );
    assert_eq!(f.store.desktops(), vec![row]);
}

#[tokio::test]
async fn displays_are_distinct_per_vm_and_stable_per_agent() {
    let (f, _) = with_desktops();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let a = f
        .lifecycle
        .ensure_desktop(&shared(USER), AGENT)
        .await
        .unwrap()
        .0;
    let b = f
        .lifecycle
        .ensure_desktop(&shared(USER), OTHER_AGENT)
        .await
        .unwrap()
        .0;
    assert_eq!((a.display, b.display), (1, 2));
    // Stopping and ensuring again keeps the agent's display and reuses the row.
    f.lifecycle
        .stop_desktop(&shared(USER), AGENT)
        .await
        .unwrap();
    let again = f
        .lifecycle
        .ensure_desktop(&shared(USER), AGENT)
        .await
        .unwrap()
        .0;
    assert_eq!(again.display, 1);
    assert_eq!(f.store.desktops().len(), 2);
}

#[tokio::test]
async fn stop_desktop_closes_the_row_and_is_idempotent() {
    let (f, desktops) = with_desktops();
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    f.lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap();
    for _ in 0..2 {
        let row = f
            .lifecycle
            .stop_desktop(&isolated(USER, AGENT), AGENT)
            .await
            .unwrap();
        assert_eq!(row.state, DesktopState::Closed);
    }
    assert_eq!(f.store.desktops()[0].state, DesktopState::Closed);
    assert_eq!(
        desktops.calls().iter().filter(|c| c.op == "stop").count(),
        2
    );
}

#[tokio::test]
async fn a_failing_daemon_leaves_the_row_closed_and_reports_unavailable() {
    let (f, desktops) = with_desktops();
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    desktops.fail_on("ensure");
    let err = f
        .lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(f.store.desktops()[0].state, DesktopState::Closed);
    desktops.succeed_on("ensure");
    f.lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap();
    assert_eq!(f.store.desktops()[0].state, DesktopState::Active);
}

#[tokio::test]
async fn a_failing_stop_keeps_the_desktop_active() {
    let (f, desktops) = with_desktops();
    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    f.lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap();
    desktops.fail_on("stop");
    let err = f
        .lifecycle
        .stop_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(f.store.desktops()[0].state, DesktopState::Active);
}

#[tokio::test]
async fn desktops_need_a_running_vm_and_the_right_agent() {
    let (f, desktops) = with_desktops();
    let err = f
        .lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::NotFound);

    f.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    // An isolated VM only hosts its own agent.
    let err = f
        .lifecycle
        .ensure_desktop(&isolated(USER, AGENT), OTHER_AGENT)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);

    f.lifecycle.sleep(&isolated(USER, AGENT)).await.unwrap();
    let err = f
        .lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    // Only the pause's filesystem sync reached the daemon.
    let ops: Vec<_> = desktops.calls().iter().map(|c| c.op).collect();
    assert_eq!(ops, ["sync_filesystems"]);
}

#[tokio::test]
async fn an_agent_the_user_does_not_own_gets_no_desktop() {
    let (f, desktops) = with_desktops();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let err = f
        .lifecycle
        .ensure_desktop(&shared(USER), "01ARZ3NDEKTSV4RRFFQ69G5FB1")
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(desktops.calls().len(), 0);
    assert_eq!(f.store.desktops().len(), 0);
}

#[tokio::test]
async fn stopping_an_unknown_desktop_is_not_found() {
    let (f, _) = with_desktops();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let err = f
        .lifecycle
        .stop_desktop(&shared(USER), AGENT)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::NotFound);
}
