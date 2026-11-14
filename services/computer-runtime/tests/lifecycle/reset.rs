//! Reset, and archived VMs: waking from cold storage or rebuilding.

use std::time::Duration;

use crate::common::{shared, Fixture, TimedFixture, USER};
use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::driver::Observe;
use computer_runtime::lifecycle::{Lifecycle, IMAGE_MOVE_QUIET_SECS};
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::memory::{Write, WriteFault};
use computer_runtime::store::{Pending, VmOp, VmRow, VmStore};
use tonic::Code;

use crate::wake_sleep::{recording_forgets, syncs, SYNC_DELAY};
use crate::{reasons_of, row_of, states, SHORT_LEASE};

/// How long the lifecycle uses an image digest it read before reading it again (seconds).
const DIGEST_REFRESH_SECS: i64 = 60;

/// A reset, an archive and a retire each replace or stop the guest, so each forgets it.
#[tokio::test]
async fn reset_archive_and_retire_forget_the_guest() {
    let (f, desktops) = recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(desktops.forgotten().len(), 2, "start, reset");

    let archived = archive(&f.lifecycle).await;
    // Pause, hibernate, archive.
    assert_eq!(desktops.forgotten().len(), 5, "archive");

    let (f, desktops) = recording_forgets(Fixture::new());
    f.driver.fail_on("start");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    let failed = f.lifecycle.status(&shared(USER)).await.unwrap();
    assert_eq!(failed.state, VmState::Failed);
    f.lifecycle
        .advance(&failed, Transition::Retire)
        .await
        .unwrap();
    assert_eq!(
        desktops.forgotten(),
        vec![failed.id.clone(); 2],
        "start, retire"
    );
    assert_ne!(archived.id, failed.id);
}

/// A reset of a RUNNING VM flushes the guest's filesystems before the driver rebuilds it, as
/// the rebuild deletes its snapshot.
#[tokio::test(start_paused = true)]
async fn a_reset_of_a_running_vm_syncs_its_filesystems_first() {
    let (f, desktops) = recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.set_sync_delay(SYNC_DELAY);
    let lifecycle = f.lifecycle.clone();
    let resetting = tokio::spawn(async move { lifecycle.reset(&shared(USER)).await });

    tokio::time::sleep(SYNC_DELAY / 2).await;
    assert_eq!(syncs(&desktops), 1);
    assert_eq!(f.driver.count("reset"), 0, "reset while the sync ran");

    let row = resetting.await.unwrap().unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.count("reset"), 1);
}

/// A guest that is not running has nothing to flush: the reset of a PAUSED VM, and of a FAILED
/// one (by the user or by `ensure_running`), syncs nothing.
#[tokio::test]
async fn a_reset_of_a_vm_that_is_not_running_does_not_sync() {
    let (f, desktops) = recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert_eq!(syncs(&desktops), 1, "the pause");
    f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(syncs(&desktops), 1, "reset of a paused VM");

    let (f, desktops) = recording_forgets(Fixture::new());
    f.driver.fail_on("start");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    f.driver.succeed_on("start");
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.driver.fail_on("reset");
    f.lifecycle.reset(&shared(USER)).await.unwrap_err();
    f.driver.succeed_on("reset");
    f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(f.driver.count("reset"), 3);
    assert_eq!(syncs(&desktops), 1, "only the reset of the running VM");
}

/// A sync that fails is only logged: the reset goes on.
#[tokio::test]
async fn a_reset_goes_on_when_the_sync_fails() {
    let (f, desktops) = recording_forgets(Fixture::new());
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    desktops.fail_on("sync_filesystems");

    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();

    assert_eq!(row.state, VmState::Running);
    assert_eq!(syncs(&desktops), 1);
    assert_eq!(f.driver.count("reset"), 1);
}

/// The digest of a RUNNING VM's target image is read again at most every
/// [`DIGEST_REFRESH_SECS`]: a rebuild is not noticed by every idle scan, but by the first one
/// that long after the last read, and the move that follows forgets the guest.
#[tokio::test]
async fn a_rebuilt_image_under_a_running_vm_is_noticed_within_the_refresh() {
    let (f, desktops) = recording_forgets(Fixture::strict());
    let timers = IdleTimers::default();
    f.driver.set_image_digest(Some("digest-a"));
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.clock.advance(IMAGE_MOVE_QUIET_SECS);
    assert_eq!(f.lifecycle.idle_tick(&timers).await, 0, "on its image");

    f.driver.set_image_digest(Some("digest-b"));
    f.clock.advance(DIGEST_REFRESH_SECS - 1);
    assert_eq!(f.lifecycle.idle_tick(&timers).await, 0);
    assert_eq!(
        f.driver.count("reset"),
        0,
        "the digest was read again too soon"
    );

    f.clock.advance(1);
    assert_eq!(f.lifecycle.idle_tick(&timers).await, 1);
    assert_eq!(f.driver.count("reset"), 1);
    assert_eq!(row_of(&f.store).image_digest.as_deref(), Some("digest-b"));
    assert_eq!(desktops.forgotten().len(), 2, "start, reset");
}

#[tokio::test]
async fn reset_rebuilds_from_any_state_and_keeps_the_vm() {
    let f = Fixture::new();
    let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(row.id, first.id);
    assert_eq!(row.state, VmState::Running);
    assert_eq!(f.driver.count("reset"), 1);
    // Hibernated -> starting (reset) -> running (started).
    let tail: Vec<_> = states(&f).into_iter().rev().take(2).collect();
    assert_eq!(
        tail,
        vec![
            (Some(VmState::Starting), VmState::Running, "started".into()),
            (Some(VmState::Hibernated), VmState::Starting, "reset".into()),
        ]
    );
}

/// Hibernates then archives the shared VM, as the idle loop's archive step does.
async fn archive(lc: &Lifecycle) -> VmRow {
    lc.ensure_running(&shared(USER)).await.unwrap();
    lc.sleep(&shared(USER)).await.unwrap();
    lc.sleep(&shared(USER)).await.unwrap();
    let row = lc.status(&shared(USER)).await.unwrap();
    let archived = lc.advance(&row, Transition::Archive).await.unwrap();
    assert_eq!(
        (archived.state, archived.pending),
        (VmState::Archived, None)
    );
    archived
}

#[tokio::test]
async fn an_archived_vm_wakes_from_cold_storage_and_keeps_its_volume() {
    let f = Fixture::new();
    let archived = archive(&f.lifecycle).await;
    let volume = f.driver.observe(&archived.spec()).await.unwrap().volume_id;
    assert!(volume.is_some());

    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(
        (row.id.as_str(), row.state),
        (archived.id.as_str(), VmState::Running)
    );
    assert_eq!(row.pending, None);
    assert_eq!(f.driver.count("restore_archived"), 1);
    assert_eq!(f.driver.count("reset"), 0);
    let woke = f.driver.observe(&row.spec()).await.unwrap();
    assert_eq!(woke.volume_id, volume);
    assert!(!woke.archived);
    assert_eq!(
        states(&f).last().cloned(),
        Some((Some(VmState::Archived), VmState::Running, "wake".into()))
    );
}

#[tokio::test]
async fn reset_from_archived_still_rebuilds_and_keeps_the_vm() {
    let f = Fixture::new();
    let archived = archive(&f.lifecycle).await;
    let row = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!(
        (row.id.as_str(), row.state),
        (archived.id.as_str(), VmState::Running)
    );
    assert_eq!(f.driver.count("reset"), 1);
    assert_eq!(f.driver.count("restore_archived"), 0);
}

/// A wake from ARCHIVED whose driver call fails leaves the VM ARCHIVED (its volume is still in
/// cold storage) and releases the claim: a retry wakes it, and reset is not kept busy.
#[tokio::test]
async fn a_failed_wake_from_archived_stays_archived_and_releases_its_claim() {
    let f = Fixture::new();
    archive(&f.lifecycle).await;
    f.driver.fail_on("restore_archived");
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_failed")
    );
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Archived, None));

    f.driver.succeed_on("restore_archived");
    let woke = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!((woke.state, woke.pending), (VmState::Running, None));
    assert_eq!(f.driver.count("restore_archived"), 2);
}

/// A wake from ARCHIVED hung past its deadline is abandoned: ARCHIVED cannot fail, so the VM
/// stays ARCHIVED and only the claim is released.
#[tokio::test(start_paused = true)]
async fn a_wake_from_archived_past_its_deadline_stays_archived_and_releases_its_claim() {
    let f = TimedFixture::new();
    archive(&f.lifecycle).await;
    f.driver.set_delay(Duration::from_secs(1_000_000));
    let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_timeout")
    );
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Archived, None));
    assert_eq!(f.driver.count("restore_archived"), 0);
}

/// A wake from ARCHIVED whose holder loses its lease (a renewal committed unseen as it
/// stopped) releases the claim on the row it renewed and leaves the VM ARCHIVED.
#[tokio::test(start_paused = true)]
async fn a_wake_from_archived_that_loses_its_lease_stays_archived_and_releases_its_claim() {
    let f = TimedFixture::with_claim_timeout(SHORT_LEASE);
    archive(&f.lifecycle).await;
    f.driver.set_delay(Duration::from_secs(100));
    let lc = f.lifecycle.clone();
    let wake = tokio::spawn(async move { lc.ensure_running(&shared(USER)).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let claimed = row_of(&f.store);
    assert_eq!(claimed.pending.map(|p| p.op), Some(VmOp::Wake));
    // The renewal at 4 s is lost; the one at 8 s lands but never answers; the stop at 9 s wins.
    f.store.fail_writes(Write::Claim, WriteFault::Lost, 1);
    tokio::time::sleep(Duration::from_secs(4)).await;
    f.store.fail_writes(Write::Claim, WriteFault::Hung, 1);

    let err = wake.await.unwrap().unwrap_err();
    assert_eq!((err.code(), err.message()), (Code::Aborted, "lease_lost"));
    let row = row_of(&f.store);
    assert_eq!((row.state, row.pending), (VmState::Archived, None));
    assert_eq!(row.version, claimed.version + 2);
    assert_eq!(f.driver.count("restore_archived"), 0);
    assert_eq!(
        reasons_of(&f.store),
        ["create", "started", "pause", "hibernate", "archive"]
    );
}

/// An expired wake claim on an ARCHIVED VM (its holder died) is released, as the idle sweep
/// does, and the wake is driven again.
#[tokio::test]
async fn an_expired_wake_claim_on_an_archived_vm_is_taken_over() {
    let f = Fixture::new();
    let archived = archive(&f.lifecycle).await;
    let expired = Pending {
        op: VmOp::Wake,
        until: f.clock.now_secs() - 1,
    };
    f.store
        .claim(&archived, Some(expired))
        .await
        .unwrap()
        .unwrap();
    let woke = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!((woke.state, woke.pending), (VmState::Running, None));
    assert_eq!(f.driver.count("restore_archived"), 1);
}

/// An ARCHIVED VM with nothing in cold storage (archived by an older release, without a driver
/// call) answers `FAILED_PRECONDITION` (`vm_archive_missing`), stays ARCHIVED with no claim and
/// boots nothing in its place; a reset brings it back.
#[tokio::test]
async fn an_archived_vm_with_nothing_archived_must_be_reset() {
    let f = Fixture::strict();
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    f.lifecycle.sleep(&shared(USER)).await.unwrap();
    let row = row_of(&f.store);
    let now = f.clock.now_secs();
    f.store
        .transition(&row, VmState::Archived, "archive", now, false, None)
        .await
        .unwrap()
        .unwrap();
    for _ in 0..2 {
        let err = f.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, "vm_archive_missing")
        );
        let row = row_of(&f.store);
        assert_eq!((row.state, row.pending), (VmState::Archived, None));
    }
    assert_eq!(f.driver.count("restore_archived"), 2);
    assert_eq!((f.driver.count("start"), f.driver.count("reset")), (1, 0));

    let reset = f.lifecycle.reset(&shared(USER)).await.unwrap();
    assert_eq!((reset.state, reset.pending), (VmState::Running, None));
}
