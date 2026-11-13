//! A VM records the image version and digest it cold-booted from. A PAUSED, HIBERNATED or
//! ARCHIVED VM off the target image (another version, or a digest that is not the target's now on
//! disk) is reset onto the target (a cold boot that keeps the VM and its volume) the next time it
//! is ensured, instead of being resumed or restored. RUNNING VMs: see `image_running`.

use std::sync::Arc;

use crate::common::{shared, Fixture, IMAGE, USER};
use computer_runtime::driver::Observe;
use computer_runtime::lifecycle::{classify_image_versions, ImageVersionReport, Lifecycle};
use computer_runtime::machine::{Transition, VmState};
use computer_runtime::store::{ImageVersionCount, VmRow, VmStore};

/// The image version a deploy moved `VM_IMAGE_VERSION` to.
pub(crate) const TARGET: &str = "img-2";

/// A lifecycle over `f`'s store, driver and clock whose target image is [`TARGET`].
pub(crate) fn retargeted(f: &Fixture) -> Arc<Lifecycle> {
    let lifecycle = Lifecycle::new(
        f.store.clone(),
        f.driver.clone(),
        f.clock.clone(),
        TARGET.into(),
    );
    Arc::new(lifecycle.with_settings(f.store.clone()))
}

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
async fn a_sleeping_vm_on_a_rebuilt_image_is_reset_instead_of_woken_and_keeps_its_volume() {
    for depth in 1..4 {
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

#[tokio::test]
async fn a_sleeping_vm_on_an_old_version_wakes_onto_the_target() {
    for depth in 1..4 {
        let f = Fixture::strict();
        f.driver.set_image_digest(Some("digest-a"));
        let first = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        let asleep = put_to_sleep(&f, depth).await;

        let row = retargeted(&f).ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(
            (row.id.as_str(), row.state, row.image_version.as_str()),
            (first.id.as_str(), VmState::Running, TARGET),
            "from {:?}",
            asleep.state
        );
        assert_eq!(row.image_digest.as_deref(), Some("digest-a"));
        assert_eq!(f.driver.count("reset"), 1, "from {:?}", asleep.state);
        for woken in ["resume", "restore", "restore_archived"] {
            assert_eq!(f.driver.count(woken), 0, "{woken} from {:?}", asleep.state);
        }
    }
}

fn count(image_version: &str, count: i64) -> ImageVersionCount {
    ImageVersionCount {
        image_version: image_version.into(),
        count,
    }
}

#[tokio::test]
async fn startup_counts_vms_per_image_version_and_names_versions_not_installed() {
    let f = Fixture::strict();
    for user in ["01ARZ3NDEKTSV4RRFFQ69G5FB1", "01ARZ3NDEKTSV4RRFFQ69G5FB2"] {
        f.lifecycle.ensure_running(&shared(user)).await.unwrap();
    }
    retargeted(&f).ensure_running(&shared(USER)).await.unwrap();

    let counts = f.store.image_version_counts().await.unwrap();
    assert_eq!(counts, [count(IMAGE, 2), count(TARGET, 1)]);

    let report = classify_image_versions(&counts, TARGET, &|v| v == TARGET);
    assert_eq!(
        report,
        ImageVersionReport {
            on_target: 1,
            on_other_versions: 2,
            not_installed: vec![count(IMAGE, 2)],
        }
    );
    let report = classify_image_versions(&counts, TARGET, &|_| true);
    assert_eq!(report.not_installed, []);
}
