//! A VM records the image digest it cold-booted from; one whose recorded digest is not the
//! digest of its image now on disk is reset (a cold boot that keeps the VM and its volume) the
//! next time it is ensured, instead of being resumed or restored.

use crate::common::{shared, Fixture, USER};
use computer_runtime::driver::Observe;
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::store::VmRow;

/// Puts the started shared VM `depth` steps to sleep: 0 RUNNING, 1 PAUSED, 2 HIBERNATED,
/// 3 ARCHIVED.
async fn put_to_sleep(f: &Fixture, depth: usize) -> VmRow {
    for _ in 0..depth.min(2) {
        f.lifecycle.sleep(&shared(USER)).await.unwrap();
    }
    let row = f.lifecycle.status(&shared(USER)).await.unwrap();
    if depth < 3 {
        return row;
    }
    f.lifecycle
        .advance(&row, Transition::Archive)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_vm_on_a_rebuilt_image_is_reset_instead_of_woken_and_keeps_its_volume() {
    for depth in 0..4 {
        let f = Fixture::strict();
        f.driver.set_image_digest(Some("digest-a"));
        let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(first.image_digest.as_deref(), Some("digest-a"));
        let volume = f.driver.observe(&first.spec()).await.unwrap().volume_id;
        let asleep = put_to_sleep(&f, depth).await;

        f.driver.set_image_digest(Some("digest-b"));
        let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(
            (row.id.as_str(), row.state, row.pending),
            (first.id.as_str(), VmState::Running, None),
            "from {:?}",
            asleep.state
        );
        assert_eq!(row.image_digest.as_deref(), Some("digest-b"));
        assert_eq!(f.driver.count("reset"), 1, "from {:?}", asleep.state);
        for woken in ["resume", "restore", "restore_archived"] {
            assert_eq!(f.driver.count(woken), 0, "{woken} from {:?}", asleep.state);
        }
        assert_eq!(
            f.driver.observe(&row.spec()).await.unwrap().volume_id,
            volume
        );

        f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(f.driver.count("reset"), 1, "reset once per image");
    }
}

#[tokio::test]
async fn a_vm_on_the_current_image_wakes_as_before() {
    for (depth, woken) in [(1, "resume"), (2, "restore"), (3, "restore_archived")] {
        let f = Fixture::strict();
        f.driver.set_image_digest(Some("digest-a"));
        f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        put_to_sleep(&f, depth).await;

        let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(row.state, VmState::Running);
        assert_eq!(row.image_digest.as_deref(), Some("digest-a"));
        assert_eq!((f.driver.count(woken), f.driver.count("reset")), (1, 0));
    }
}

#[tokio::test]
async fn a_vm_without_a_recorded_digest_is_reset_once_its_image_has_one() {
    let f = Fixture::strict();
    let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(first.image_digest, None, "the image has no digest");
    put_to_sleep(&f, 2).await;

    f.driver.set_image_digest(Some("digest-a"));
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.image_digest.as_deref(), Some("digest-a"));
    assert_eq!((f.driver.count("reset"), f.driver.count("restore")), (1, 0));
}

#[tokio::test]
async fn an_image_without_a_digest_never_resets_a_vm() {
    let f = Fixture::strict();
    f.driver.set_image_digest(Some("digest-a"));
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    put_to_sleep(&f, 2).await;

    f.driver.set_image_digest(None);
    let row = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(row.state, VmState::Running);
    assert_eq!((f.driver.count("restore"), f.driver.count("reset")), (1, 0));
}
