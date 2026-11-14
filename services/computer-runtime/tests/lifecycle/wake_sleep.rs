//! Ensure, wake and sleep, failed driver calls, isolated VMs and activity.

use std::sync::Arc;
use std::time::Duration;

use crate::common::{self, isolated, shared, Fixture, AGENT, USER};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::driver::VmDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use computer_runtime::store::{VmOp, VmStore};
use tonic::Code;

use crate::states;

/// `f` with its lifecycle rebuilt over a desktop driver that records which guests it forgot.
pub(crate) fn recording_forgets(mut f: Fixture) -> (Fixture, Arc<FakeDesktopDriver>) {
    let desktops = Arc::new(FakeDesktopDriver::new());
    let lifecycle = Lifecycle::new(
        f.store.clone(),
        f.driver.clone(),
        f.clock.clone(),
        common::IMAGE.into(),
    );
    let lifecycle = lifecycle.with_settings(f.store.clone());
    f.lifecycle = Arc::new(lifecycle.with_desktops(desktops.clone()));
    (f, desktops)
}

/// How long a recorded `sync_filesystems` holds before it answers, when a test watches what
/// happens while it runs.
pub(crate) const SYNC_DELAY: Duration = Duration::from_secs(1);

/// How many `sync_filesystems` calls `desktops` has seen.
pub(crate) fn syncs(desktops: &FakeDesktopDriver) -> usize {
    let calls = desktops.calls();
    calls.iter().filter(|c| c.op == "sync_filesystems").count()
}

/// A pause flushes the guest's filesystems before the VMM is paused, so the snapshot holds no
/// half-written file.
#[tokio::test(start_paused = true)]
async fn a_pause_syncs_the_guest_filesystems_before_pausing() {
    let (f, desktops) = recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.set_sync_delay(SYNC_DELAY);
    let lifecycle = f.lifecycle.clone();
    let sleeping = tokio::spawn(async move { lifecycle.sleep(&shared(USER)).await });

    tokio::time::sleep(SYNC_DELAY / 2).await;
    assert_eq!(syncs(&desktops), 1);
    assert_eq!(f.driver.count("pause"), 0, "paused while the sync ran");

    let paused = sleeping.await.unwrap().unwrap();
    assert_eq!(paused.state, VmState::Paused);
    assert_eq!(f.driver.count("pause"), 1);
}

/// A sync that fails is only logged: the pause goes on.
#[tokio::test]
async fn a_pause_goes_on_when_the_sync_fails() {
    let (f, desktops) = recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.fail_on("sync_filesystems");

    let paused = f.lifecycle.sleep(&shared(USER)).await.unwrap();

    assert_eq!(paused.state, VmState::Paused);
    assert_eq!(syncs(&desktops), 1);
    assert_eq!(f.driver.count("pause"), 1);
}

/// Every sleep and wake replaces or stops the guest, so each one forgets it (its daemon channel
/// and image digest) before anything else reaches the VM; an ensure of a RUNNING VM forgets
/// nothing.
#[tokio::test]
async fn each_sleep_and_wake_forgets_the_guest_and_running_forgets_nothing() {
    let (f, desktops) = recording_forgets(Fixture::new());
    let key = shared(USER);
    let id = f.lifecycle.ensure_running(&key).await.unwrap().id;
    f.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!(
        desktops.forgotten(),
        std::slice::from_ref(&id),
        "only the start"
    );

    for (step, forgets) in [
        ("pause", 2),
        ("resume", 3),
        ("pause", 4),
        ("hibernate", 5),
        ("restore", 6),
    ] {
        if matches!(step, "resume" | "restore") {
            f.lifecycle.ensure_running(&key).await.unwrap();
        } else {
            f.lifecycle.sleep(&key).await.unwrap();
        }
        assert_eq!(
            f.driver.count(step),
            if step == "pause" { forgets / 2 } else { 1 }
        );
        assert_eq!(desktops.forgotten().len(), forgets, "{step}");
    }
    assert!(desktops.forgotten().iter().all(|v| *v == id));
}

/// A VM whose VMM is gone is failed `vmm_lost` and forgotten, then reset (forgotten again by
/// its bring-up).
#[tokio::test]
async fn a_vm_failed_vmm_lost_is_forgotten() {
    let (f, desktops) = recording_forgets(Fixture::strict());
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.stop(&row.spec()).await.unwrap();

    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();

    let reasons: Vec<_> = states(&f).into_iter().map(|(_, _, r)| r).collect();
    assert!(reasons.iter().any(|r| r == "vmm_lost"), "{reasons:?}");
    assert_eq!(f.driver.count("reset"), 1);
    // The start, the `vmm_lost` failure, the reset.
    assert_eq!(desktops.forgotten(), vec![row.id.clone(); 3]);
}

#[tokio::test]
async fn ensure_running_creates_a_vm_and_starts_it() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert!(!row.shared_enabled);
    assert_eq!(f.driver.count("start"), 1);
    assert_eq!(
        states(&f),
        vec![
            (None, VmState::Starting, "create".into()),
            (Some(VmState::Starting), VmState::Running, "started".into()),
        ]
    );
}

#[tokio::test]
async fn ensure_running_is_idempotent_while_running() {
    let f = Fixture::new();
    let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let again = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(again.id, first.id);
    // Activity bumps the version so a racing stale-row writer loses its CAS.
    assert_eq!(again.version, first.version + 1);
    assert_eq!(f.driver.count("start"), 1);
    assert_eq!(f.store.events().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn concurrent_ensure_running_starts_one_vm() {
    let f = Fixture::new();
    f.driver.set_delay(Duration::from_secs(5));
    let calls: Vec<_> = (0..8)
        .map(|_| {
            let lc = f.lifecycle.clone();
            tokio::spawn(async move { lc.ensure_running(&shared(USER)).await })
        })
        .collect();
    let mut ids = std::collections::HashSet::new();
    for c in calls {
        ids.insert(c.await.unwrap().unwrap().id);
    }
    assert_eq!(ids.len(), 1);
    assert_eq!(f.store.rows().len(), 1);
    assert_eq!(f.driver.count("start"), 1);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
}

#[tokio::test(start_paused = true)]
async fn concurrent_wake_resumes_once() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let calls: Vec<_> = (0..6)
        .map(|_| {
            let lc = f.lifecycle.clone();
            tokio::spawn(async move { lc.ensure_running(&shared(USER)).await })
        })
        .collect();
    for c in calls {
        c.await.unwrap().unwrap();
    }
    assert_eq!(f.driver.count("resume"), 1);
    assert_eq!(f.store.rows()[0].state, VmState::Running);
}

#[tokio::test(start_paused = true)]
async fn sleep_racing_a_wake_is_busy_and_the_row_and_driver_agree() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.set_delay(Duration::from_secs(5));
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;

    // The driver is still resuming: the row stays paused and a second sleep is refused.
    assert_eq!(f.store.rows()[0].state, VmState::Paused);
    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "vm_busy");

    assert_eq!(wake.await.unwrap().unwrap().state, VmState::Running);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.driver.count("hibernate"), 0);
    assert_eq!(f.driver.count("resume"), 1);
}

#[tokio::test]
async fn sleep_steps_running_to_paused_to_hibernated_then_refuses() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Paused
    );
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Hibernated
    );
    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(
        (f.driver.count("pause"), f.driver.count("hibernate")),
        (1, 1)
    );
}

#[tokio::test]
async fn ensure_running_wakes_paused_and_hibernated_vms() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert_eq!(
        f.lifecycle
            .ensure_running(&shared(USER))
            .await
            .unwrap()
            .state,
        VmState::Running
    );
    assert_eq!(f.driver.count("resume"), 1);
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert_eq!(
        f.lifecycle
            .ensure_running(&shared(USER))
            .await
            .unwrap()
            .state,
        VmState::Running
    );
    assert_eq!(f.driver.count("restore"), 1);
}

#[tokio::test]
async fn status_and_sleep_of_a_missing_vm_are_not_found() {
    let f = Fixture::new();
    assert_eq!(
        f.lifecycle.status(&shared(USER)).await.unwrap_err().code(),
        Code::NotFound
    );
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap_err().code(),
        Code::NotFound
    );
    assert_eq!(
        f.lifecycle.reset(&shared(USER)).await.unwrap_err().code(),
        Code::NotFound
    );
}

#[tokio::test]
async fn a_failed_start_marks_the_vm_failed_and_the_next_ensure_resets_it() {
    let f = Fixture::new();
    f.driver.fail_on("start");
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(f.store.rows()[0].state, VmState::Failed);

    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.count("start"), 1);
    assert_eq!(f.driver.count("reset"), 1);
}

#[tokio::test]
async fn a_failed_wake_marks_the_vm_failed() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.driver.fail_on("resume");
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(f.store.rows()[0].state, VmState::Failed);
}

#[tokio::test]
async fn a_failed_pause_leaves_the_state_unchanged_and_releases_its_claim() {
    let f = Fixture::new();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.fail_on("pause");
    let err = f.lifecycle.sleep(&shared(USER)).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    let row = f.store.rows().remove(0);
    assert_eq!((row.state, row.pending), (VmState::Running, None));
    assert_eq!(f.store.events().len(), 2);
    // Released, the VM is usable at once.
    f.driver.succeed_on("pause");
    assert_eq!(
        f.lifecycle.sleep(&shared(USER)).await.unwrap().state,
        VmState::Paused
    );
}

#[tokio::test]
async fn isolated_vms_need_an_owned_agent() {
    let f = Fixture::new();
    let row = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_eq!(row.agent_id.as_deref(), Some(AGENT));
    assert!(!row.shared_enabled);

    let other = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    let err = f
        .lifecycle
        .ensure_running(&isolated(USER, other))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    let err = f
        .lifecycle
        .ensure_running(&isolated("01ARZ3NDEKTSV4RRFFQ69G5FAY", AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(f.store.rows().len(), 1);
    assert_eq!(f.driver.count("start"), 1);
}

#[tokio::test]
async fn shared_and_isolated_vms_of_one_user_are_independent() {
    let f = Fixture::new();
    let s = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let i = f
        .lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    assert_ne!(s.id, i.id);
    f.lifecycle.sleep(&isolated(USER, AGENT)).await.unwrap();
    assert_eq!(
        f.lifecycle.status(&shared(USER)).await.unwrap().state,
        VmState::Running
    );
}

#[tokio::test]
async fn touch_records_activity_and_bumps_the_version_unless_claimed() {
    let f = Fixture::new();
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(10);
    f.store.touch(&row, common::T0 + 10).await.unwrap();
    let touched = f.store.rows().remove(0);
    assert_eq!(touched.version, row.version + 1);
    assert_eq!(touched.last_active_at, common::T0 + 10);

    // Under a claim (a driver call in flight) touch changes nothing.
    let claim = computer_runtime::store::Pending {
        op: VmOp::Pause,
        until: common::T0 + 1_000,
    };
    let claimed = f.store.claim(&touched, Some(claim)).await.unwrap().unwrap();
    f.store.touch(&claimed, common::T0 + 20).await.unwrap();
    assert_eq!(f.store.rows().remove(0), claimed);
}
