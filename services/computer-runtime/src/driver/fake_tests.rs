//! Tests of `fake.rs`: the lenient and strict fakes over every operation.

use std::time::Duration;

use super::{FakeDriver, Observe, Observed, VmDriver, VmSpec, VmmState};
use crate::machine::VmKind;

fn spec(id: &str) -> VmSpec {
    VmSpec {
        id: id.into(),
        user_id: "user".into(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: "img".into(),
    }
}

async fn run(d: &FakeDriver, op: &str, vm: &VmSpec) -> Result<(), super::DriverError> {
    match op {
        "start" => d.start(vm).await,
        "pause" => d.pause(vm).await,
        "resume" => d.resume(vm).await,
        "hibernate" => d.hibernate(vm).await,
        "restore" => d.restore(vm).await,
        "reset" => d.reset(vm).await,
        "stop" => d.stop(vm).await,
        "archive" => d.archive(vm).await,
        "restore_archived" => d.restore_archived(vm).await,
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
