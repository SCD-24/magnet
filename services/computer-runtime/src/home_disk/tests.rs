use super::{BootPlacement, DurableDisk, HomeDisk};

const HERE: &str = "node-a";

fn disk(pin: Option<&str>, generation: i64, durable: Option<i64>) -> HomeDisk {
    HomeDisk {
        pinned_node_id: pin.map(Into::into),
        disk_generation: generation,
        lease_epoch: 0,
        durable: durable.map(|g| DurableDisk {
            object_ref: "k".into(),
            generation: g,
        }),
    }
}

fn refused(stale: bool) -> BootPlacement {
    BootPlacement::Refused {
        stale_copy_available: stale,
    }
}

#[test]
fn the_default_placement_boots_anywhere() {
    assert_eq!(
        HomeDisk::default().boot_placement(HERE),
        BootPlacement::Allowed
    );
}

#[test]
fn a_current_durable_copy_boots_on_any_node_pinned_or_not() {
    for pin in [None, Some("node-b"), Some(HERE)] {
        assert_eq!(
            disk(pin, 3, Some(3)).boot_placement(HERE),
            BootPlacement::Allowed
        );
    }
}

#[test]
fn the_pinned_node_boots_its_own_newer_disk() {
    assert_eq!(
        disk(Some(HERE), 4, Some(3)).boot_placement(HERE),
        BootPlacement::Allowed
    );
    assert_eq!(
        disk(Some(HERE), 4, None).boot_placement(HERE),
        BootPlacement::Allowed
    );
}

#[test]
fn another_node_is_refused_and_told_whether_a_stale_copy_exists() {
    assert_eq!(
        disk(Some("node-b"), 4, None).boot_placement(HERE),
        refused(false)
    );
    assert_eq!(
        disk(Some("node-b"), 4, Some(3)).boot_placement(HERE),
        refused(true)
    );
}

#[test]
fn a_disk_that_was_shut_down_but_is_pinned_nowhere_fails_closed() {
    assert_eq!(disk(None, 2, None).boot_placement(HERE), refused(false));
    assert_eq!(disk(None, 2, Some(1)).boot_placement(HERE), refused(true));
}

#[test]
fn a_pinned_generation_zero_disk_is_still_only_for_its_node() {
    assert_eq!(
        disk(Some("node-b"), 0, None).boot_placement(HERE),
        refused(false)
    );
}

#[test]
fn a_stale_copy_never_counts_as_current() {
    assert!(!disk(None, 5, Some(4)).durable_is_current());
    assert!(disk(None, 5, Some(5)).durable_is_current());
    assert!(!disk(None, 0, None).durable_is_current());
}

#[test]
fn validate_accepts_what_the_constraints_allow_and_rejects_the_rest() {
    assert!(disk(Some("n"), 2, Some(2)).validate().is_ok());
    assert!(HomeDisk::default().validate().is_ok());
    assert!(disk(None, -1, None).validate().is_err());
    assert!(disk(Some(""), 0, None).validate().is_err());
    assert!(disk(None, 1, Some(2)).validate().is_err());
    assert!(disk(None, 1, Some(-1)).validate().is_err());
    let mut empty_ref = disk(None, 1, Some(1));
    empty_ref.durable.as_mut().unwrap().object_ref.clear();
    assert!(empty_ref.validate().is_err());
    let epoch = HomeDisk {
        lease_epoch: -1,
        ..Default::default()
    };
    assert!(epoch.validate().is_err());
}
