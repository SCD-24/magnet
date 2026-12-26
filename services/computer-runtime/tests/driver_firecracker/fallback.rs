use std::os::unix::fs::FileExt;
use std::path::Path;

use computer_runtime::driver::firecracker::layout::VmLayout;
use computer_runtime::driver::{ColdBootReason, Observe, Observed, Restored, VmDriver, VmmState};

use crate::common::driver_contract::{spec, Rig};
use crate::FirecrackerRig;

fn flip_byte(path: &Path, at: u64) {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    let mut byte = [0];
    file.read_exact_at(&mut byte, at).unwrap();
    file.write_all_at(&[!byte[0]], at).unwrap();
}

pub fn flip_last_byte(path: &Path) {
    let len = std::fs::metadata(path).unwrap().len();
    flip_byte(path, len - 1);
}

fn flip_first_byte(path: &Path) {
    flip_byte(path, 0);
}

fn quarantined(layout: &VmLayout) -> usize {
    std::fs::read_dir(layout.vm_dir())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("snapshot.quarantine-")
        })
        .count()
}

async fn cold_boots_after(damage: impl Fn(&VmLayout)) -> (Restored, usize) {
    let rig = FirecrackerRig::new().await;
    let (d, vm) = (rig.driver(), spec(&rig));
    d.start(&vm).await.unwrap();
    d.hibernate(&vm).await.unwrap();
    let volume_id = d.observe(&vm).await.unwrap().volume_id;
    let layout = VmLayout::new(d.config(), &vm.id).unwrap();
    damage(&layout);

    let restored = d.restore(&vm).await.unwrap();
    let expected = Observed {
        vmm: VmmState::Running,
        snapshot: false,
        archived: false,
        volume_id,
    };
    assert_eq!(d.observe(&vm).await.unwrap(), expected);
    let kept = quarantined(&layout);
    d.stop(&vm).await.unwrap();
    (restored, kept)
}

#[tokio::test]
async fn a_snapshot_firecracker_rejects_is_quarantined_and_the_vm_cold_boots() {
    for damage in [flip_last_byte, flip_first_byte] {
        let outcome = cold_boots_after(|layout| damage(&layout.snapshot_vmstate())).await;
        let rejected = Restored::ColdBoot(ColdBootReason::SnapshotRejected);
        assert_eq!(outcome, (rejected, 1));
    }
}

#[tokio::test]
async fn a_snapshot_with_an_expired_identity_cold_boots() {
    let outcome = cold_boots_after(|layout| {
        std::fs::write(layout.identity_expiry(), "1\n").unwrap();
    })
    .await;
    let renewed = Restored::ColdBoot(ColdBootReason::IdentityRenewal);
    assert_eq!(outcome, (renewed, 0));
}
