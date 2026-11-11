//! Tests of `fake.rs`: the lenient and strict fakes over every operation.

use std::time::Duration;

use super::{FakeDriver, Observe, Observed, VmDriver, VmSpec, VmmState};
use crate::machine::VmKind;

pub(super) fn spec(id: &str) -> VmSpec {
    VmSpec {
        id: id.into(),
        user_id: "user".into(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: "img".into(),
        size: None,
        fresh_root: false,
    }
}

async fn run(d: &FakeDriver, op: &str, vm: &VmSpec) -> Result<(), super::DriverError> {
    match op {
        "start" => d.start(vm).await,
        "pause" => d.pause(vm).await,
        "resume" => d.resume(vm).await,
        "hibernate" => d.hibernate(vm).await,
        "restore" => d.restore(vm).await.map(|_| ()),
        "reset" => d.reset(vm).await,
        "stop" => d.stop(vm).await,
        "archive" => d.archive(vm).await,
        "restore_archived" => d.restore_archived(vm).await.map(|_| ()),
        _ => unreachable!("{op}"),
    }
}

async fn seen(d: &FakeDriver, vm: &VmSpec) -> Observed {
    d.observe(vm).await.unwrap()
}

#[tokio::test]
async fn the_lenient_driver_runs_every_op_without_its_precondition() {
    let d = FakeDriver::new();
    for op in ["pause", "resume", "hibernate", "restore", "archive"] {
        let vm = spec(op);
        assert_eq!(run(&d, op, &vm).await, Ok(()), "{op}");
    }
    let vm = spec("running");
    d.start(&vm).await.unwrap();
    d.archive(&vm).await.unwrap();
    d.restore_archived(&spec("never-archived")).await.unwrap();
    assert_eq!(d.calls().len(), 8);
}

#[tokio::test]
async fn the_strict_driver_rejects_unmet_preconditions_and_changes_nothing() {
    let d = FakeDriver::strict();
    let fresh = spec("fresh");
    for op in [
        "pause",
        "resume",
        "hibernate",
        "restore",
        "restore_archived",
    ] {
        assert!(run(&d, op, &fresh).await.is_err(), "{op} on a fresh VM");
    }
    assert_eq!(seen(&d, &fresh).await, Observed::default());

    let vm = spec("running");
    d.start(&vm).await.unwrap();
    let before = seen(&d, &vm).await;
    assert!(d.archive(&vm).await.is_err(), "archive on a running VM");
    assert_eq!(seen(&d, &vm).await, before);
    assert_eq!(d.count("archive"), 1, "rejected calls are still recorded");
    d.pause(&vm).await.unwrap();
    let paused = seen(&d, &vm).await;
    d.restore(&vm).await.unwrap();
    d.restore_archived(&vm).await.unwrap();
    assert_eq!(seen(&d, &vm).await, paused, "restoring changes nothing");
}

#[tokio::test]
async fn the_strict_driver_walks_hibernate_archive_and_back_keeping_the_volume() {
    let d = FakeDriver::strict();
    let vm = spec("vm");
    d.start(&vm).await.unwrap();
    d.start(&vm).await.unwrap();
    let volume = seen(&d, &vm).await.volume_id;
    assert!(volume.is_some());

    d.pause(&vm).await.unwrap();
    assert_eq!(seen(&d, &vm).await.vmm, VmmState::Paused);
    d.hibernate(&vm).await.unwrap();
    d.hibernate(&vm).await.unwrap();
    let hibernated = seen(&d, &vm).await;
    assert_eq!(
        (hibernated.vmm, hibernated.snapshot),
        (VmmState::None, true)
    );

    d.archive(&vm).await.unwrap();
    d.archive(&vm).await.unwrap();
    let archived = seen(&d, &vm).await;
    assert_eq!((archived.archived, archived.snapshot), (true, false));
    assert!(
        d.restore(&vm).await.is_err(),
        "the snapshot is in cold storage"
    );

    d.restore_archived(&vm).await.unwrap();
    let back = seen(&d, &vm).await;
    assert_eq!(
        (back.vmm, back.archived, back.snapshot),
        (VmmState::Running, false, false)
    );
    assert_eq!(back.volume_id, volume);
}

#[tokio::test]
async fn restore_consumes_the_snapshot_and_stop_and_reset_keep_the_volume() {
    let d = FakeDriver::strict();
    let vm = spec("vm");
    d.start(&vm).await.unwrap();
    let volume = seen(&d, &vm).await.volume_id;
    d.hibernate(&vm).await.unwrap();
    d.restore(&vm).await.unwrap();
    assert!(!seen(&d, &vm).await.snapshot);

    d.stop(&vm).await.unwrap();
    assert!(d.restore(&vm).await.is_err(), "the snapshot was consumed");
    d.stop(&vm).await.unwrap();
    d.stop(&spec("never-started")).await.unwrap();
    assert_eq!(seen(&d, &vm).await.vmm, VmmState::None);
    d.archive(&vm).await.unwrap();
    d.reset(&vm).await.unwrap();
    let reset = seen(&d, &vm).await;
    assert_eq!((reset.vmm, reset.archived), (VmmState::Running, false));
    assert_eq!(reset.volume_id, volume);
    assert_ne!(seen(&d, &spec("never-started")).await.volume_id, volume);
}

#[tokio::test]
async fn a_failed_call_changes_nothing() {
    let d = FakeDriver::strict();
    let vm = spec("vm");
    d.fail_on("start");
    assert!(d.start(&vm).await.is_err());
    assert_eq!(seen(&d, &vm).await, Observed::default());
    d.succeed_on("start");
    d.start(&vm).await.unwrap();
    assert_eq!(seen(&d, &vm).await.vmm, VmmState::Running);
}

#[tokio::test]
async fn has_vmm_is_true_only_while_a_vmm_runs_or_pauses() {
    let d = FakeDriver::strict();
    let vm = spec("vm");
    assert!(!d.has_vmm(&vm).await.unwrap(), "unknown VM");
    d.start(&vm).await.unwrap();
    assert!(d.has_vmm(&vm).await.unwrap(), "running");
    d.pause(&vm).await.unwrap();
    assert!(d.has_vmm(&vm).await.unwrap(), "paused");
    d.stop(&vm).await.unwrap();
    assert!(!d.has_vmm(&vm).await.unwrap(), "stopped");
    assert_eq!(d.calls().len(), 3, "has_vmm is not a call");
}

#[tokio::test]
async fn has_snapshot_is_true_only_while_a_snapshot_is_on_disk() {
    let d = FakeDriver::strict();
    let vm = spec("vm");
    assert!(!d.has_snapshot(&vm).await.unwrap(), "unknown VM");
    d.start(&vm).await.unwrap();
    assert!(!d.has_snapshot(&vm).await.unwrap(), "running");
    d.pause(&vm).await.unwrap();
    d.hibernate(&vm).await.unwrap();
    assert!(d.has_snapshot(&vm).await.unwrap(), "hibernated");
    d.restore(&vm).await.unwrap();
    assert!(!d.has_snapshot(&vm).await.unwrap(), "restore consumed it");
    assert_eq!(d.calls().len(), 4, "has_snapshot is not a call");
}

#[tokio::test]
async fn fail_after_applies_the_effect_and_then_fails() {
    let d = FakeDriver::strict();
    let vm = spec("vm");
    d.start(&vm).await.unwrap();
    d.pause(&vm).await.unwrap();
    d.fail_after("hibernate");
    assert!(d.hibernate(&vm).await.is_err(), "fails after taking effect");
    let after = seen(&d, &vm).await;
    assert_eq!((after.vmm, after.snapshot), (VmmState::None, true));
    assert!(d.has_snapshot(&vm).await.unwrap(), "the snapshot is kept");
    d.succeed_on("hibernate");
    d.hibernate(&vm).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_dropped_call_changes_nothing() {
    let d = FakeDriver::new();
    let vm = spec("vm");
    d.set_delay(Duration::from_secs(10));
    let dropped = tokio::time::timeout(Duration::from_secs(1), d.start(&vm)).await;
    assert!(dropped.is_err());
    assert_eq!(seen(&d, &vm).await, Observed::default());
    assert_eq!(d.calls().len(), 0);
}

#[tokio::test]
async fn each_cold_boot_records_whether_it_asked_for_a_fresh_root() {
    let d = FakeDriver::new();
    let vm = spec("vm");
    let fresh = VmSpec {
        fresh_root: true,
        ..spec("vm")
    };
    d.start(&vm).await.unwrap();
    d.pause(&vm).await.unwrap();
    d.reset(&fresh).await.unwrap();
    d.stop(&vm).await.unwrap();
    d.set_renewal_due("vm");
    d.restore(&vm).await.unwrap();
    assert_eq!(d.fresh_roots(), [false, true, false]);
}
