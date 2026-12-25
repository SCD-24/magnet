use std::future::Future;
use std::sync::Arc;

use computer_runtime::driver::{DriverErrorKind, Observe, Observed, VmDriver, VmSpec, VmmState};
use computer_runtime::machine::VmKind;

const ABANDON_ATTEMPTS: usize = 5;

pub trait Rig {
    type Driver: VmDriver + Observe + 'static;
    fn driver(&self) -> Arc<Self::Driver>;
    fn image(&self) -> String;
    fn slow_down(&self);
    fn speed_up(&self);
    fn mid_call(&self, vm: &VmSpec) -> impl Future<Output = Option<u32>>;
    fn assert_gone(&self, pid: Option<u32>) -> impl Future<Output = ()>;
}

pub fn spec<R: Rig>(rig: &R) -> VmSpec {
    VmSpec {
        id: ulid::Ulid::generate().to_string(),
        user_id: super::USER.into(),
        kind: VmKind::Shared,
        agent_id: None,
        image_version: rig.image(),
        size: None,
        fresh_root: false,
    }
}

async fn seen<D: Observe>(d: &D, vm: &VmSpec) -> Observed {
    d.observe(vm).await.unwrap()
}

async fn started<D: VmDriver + Observe>(d: &D, vm: &VmSpec) -> String {
    d.start(vm).await.unwrap();
    let up = seen(d, vm).await;
    assert_eq!(up.vmm, VmmState::Running);
    up.volume_id.expect("a started VM has a volume")
}

async fn assert_running<D: Observe>(d: &D, vm: &VmSpec, volume: &str) {
    let o = seen(d, vm).await;
    assert_eq!(
        (o.vmm, o.snapshot, o.archived),
        (VmmState::Running, false, false),
        "{o:?}"
    );
    assert_eq!(o.volume_id.as_deref(), Some(volume));
}

pub async fn start_is_idempotent_and_creates_a_volume<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    assert_eq!(seen(&*d, &vm).await, Observed::default());
    let volume = started(&*d, &vm).await;
    d.start(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

pub async fn pause_and_resume_are_idempotent<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    for _ in 0..2 {
        d.pause(&vm).await.unwrap();
        assert_eq!(seen(&*d, &vm).await.vmm, VmmState::Paused);
    }
    for _ in 0..2 {
        d.resume(&vm).await.unwrap();
    }
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

pub async fn hibernate_and_restore_consume_the_snapshot<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    for _ in 0..2 {
        d.hibernate(&vm).await.unwrap();
        let o = seen(&*d, &vm).await;
        assert_eq!(
            (o.vmm, o.snapshot, o.archived),
            (VmmState::None, true, false)
        );
        assert_eq!(o.volume_id.as_deref(), Some(volume.as_str()));
    }
    for _ in 0..2 {
        d.restore(&vm).await.unwrap();
        assert_running(&*d, &vm, &volume).await;
    }
    d.stop(&vm).await.unwrap();
}

pub async fn archive_from_hibernated_and_restore_archived<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    d.hibernate(&vm).await.unwrap();
    for _ in 0..2 {
        d.archive(&vm).await.unwrap();
        let o = seen(&*d, &vm).await;
        assert_eq!(
            (o.vmm, o.snapshot, o.archived),
            (VmmState::None, false, true)
        );
        assert_eq!(o.volume_id.as_deref(), Some(volume.as_str()));
    }
    assert!(
        d.restore(&vm).await.is_err(),
        "the snapshot is in cold storage"
    );
    for _ in 0..2 {
        d.restore_archived(&vm).await.unwrap();
        assert_running(&*d, &vm, &volume).await;
    }
    d.stop(&vm).await.unwrap();
}

pub async fn retired_vm_cold_boots_from_the_archive<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    d.stop(&vm).await.unwrap();
    d.archive(&vm).await.unwrap();
    let o = seen(&*d, &vm).await;
    assert_eq!(
        (o.vmm, o.snapshot, o.archived),
        (VmmState::None, false, true)
    );
    d.restore_archived(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

pub async fn reset_from_running_keeps_the_volume<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    d.reset(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

pub async fn reset_from_archived_keeps_the_volume<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    d.stop(&vm).await.unwrap();
    d.archive(&vm).await.unwrap();
    d.reset(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

pub async fn stop_is_idempotent_and_safe_when_never_started<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    d.stop(&vm).await.unwrap();
    assert_eq!(seen(&*d, &vm).await, Observed::default());
    let volume = started(&*d, &vm).await;
    for _ in 0..2 {
        d.stop(&vm).await.unwrap();
        let o = seen(&*d, &vm).await;
        assert_eq!(
            (o.vmm, o.snapshot, o.archived),
            (VmmState::None, false, false)
        );
        assert_eq!(o.volume_id.as_deref(), Some(volume.as_str()));
    }
}

pub async fn destroy_is_idempotent_and_leaves_nothing_behind<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    d.destroy(&vm).await.unwrap();
    for steps in 0..3 {
        let volume = started(&*d, &vm).await;
        if steps > 0 {
            d.hibernate(&vm).await.unwrap();
        }
        if steps > 1 {
            d.archive(&vm).await.unwrap();
        }
        for _ in 0..2 {
            d.destroy(&vm).await.unwrap();
            assert_eq!(seen(&*d, &vm).await, Observed::default());
        }
        assert_ne!(started(&*d, &vm).await, volume, "the volume came back");
        d.destroy(&vm).await.unwrap();
    }
}

pub async fn unmet_preconditions_fail_and_change_nothing<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    assert!(d.restore(&vm).await.is_err(), "restore of a fresh VM");
    assert_eq!(
        d.restore_archived(&vm).await.map_err(|e| e.kind()),
        Err(DriverErrorKind::NothingArchived),
        "restore_archived of a fresh VM"
    );
    assert_eq!(seen(&*d, &vm).await, Observed::default());

    started(&*d, &vm).await;
    let running = seen(&*d, &vm).await;
    assert!(d.archive(&vm).await.is_err(), "archive with a VMM");
    assert_eq!(seen(&*d, &vm).await, running);

    d.stop(&vm).await.unwrap();
    let stopped = seen(&*d, &vm).await;
    assert!(d.restore(&vm).await.is_err(), "restore without a snapshot");
    assert_eq!(
        d.restore_archived(&vm).await.map_err(|e| e.kind()),
        Err(DriverErrorKind::NothingArchived),
        "restore_archived of a VM never archived"
    );
    assert_eq!(seen(&*d, &vm).await, stopped);
}

pub async fn an_abandoned_start_leaves_no_vmm<R: Rig>(rig: &R) {
    let d = rig.driver();
    for _ in 0..ABANDON_ATTEMPTS {
        let vm = spec(rig);
        rig.slow_down();
        let call = tokio::spawn({
            let (d, vm) = (d.clone(), vm.clone());
            async move { d.start(&vm).await }
        });
        let pid = rig.mid_call(&vm).await;
        call.abort();
        let outcome = call.await;
        rig.speed_up();
        match outcome {
            Ok(Ok(())) => {
                d.stop(&vm).await.unwrap();
                continue;
            }
            Ok(Err(e)) => panic!("start failed instead of being abandoned: {e}"),
            Err(e) => assert!(e.is_cancelled(), "start panicked: {e}"),
        }
        assert_eq!(seen(&*d, &vm).await.vmm, VmmState::None);
        rig.assert_gone(pid).await;
        d.stop(&vm).await.unwrap();
        return;
    }
    panic!("start finished before it could be abandoned, {ABANDON_ATTEMPTS} times");
}

#[allow(unused_macros)]
macro_rules! contract_tests {
    (#[$test:meta] $rig:expr) => {
        $crate::common::driver_contract::contract_tests!(@cases #[$test] $rig;
            start_is_idempotent_and_creates_a_volume,
            pause_and_resume_are_idempotent,
            hibernate_and_restore_consume_the_snapshot,
            archive_from_hibernated_and_restore_archived,
            retired_vm_cold_boots_from_the_archive,
            reset_from_running_keeps_the_volume,
            reset_from_archived_keeps_the_volume,
            stop_is_idempotent_and_safe_when_never_started,
            destroy_is_idempotent_and_leaves_nothing_behind,
            unmet_preconditions_fail_and_change_nothing,
            an_abandoned_start_leaves_no_vmm
        );
    };
    (@cases #[$test:meta] $rig:expr; $($case:ident),+) => {
        $(
            #[$test]
            async fn $case() {
                let rig = $rig;
                $crate::common::driver_contract::$case(&rig).await;
            }
        )+
    };
}

#[allow(unused_imports)]
pub(crate) use contract_tests;
