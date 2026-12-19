//! The in-memory `HomeDiskStore` mirrors Postgres: the default placement for a VM nobody wrote
//! to, what was set otherwise, and `None` for another user's or an unknown VM.

use computer_runtime::home_disk::{HomeDisk, HomeDiskStore};

use crate::common::{shared, Fixture, USER};

#[tokio::test]
async fn a_vm_reads_the_default_until_a_placement_is_set_and_hides_from_other_users() {
    let f = Fixture::new();
    let vm = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    assert_eq!(
        f.store.home_disk(USER, &vm.id).await.unwrap(),
        Some(HomeDisk::default())
    );

    let pinned = HomeDisk {
        pinned_node_id: Some("node-b".into()),
        disk_generation: 2,
        ..HomeDisk::default()
    };
    f.store.set_home_disk(&vm.id, pinned.clone());
    assert_eq!(f.store.home_disk(USER, &vm.id).await.unwrap(), Some(pinned));
    assert_eq!(
        f.store.home_disk("someone-else", &vm.id).await.unwrap(),
        None
    );
    assert_eq!(f.store.home_disk(USER, "no-such-vm").await.unwrap(), None);
}
