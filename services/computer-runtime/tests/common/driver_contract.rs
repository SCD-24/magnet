//! The behaviour every [`VmDriver`] shares, as generic cases over a [`Rig`]. Each case works on
//! fresh VMs (ulid ids) and stops the VMs it starts. [`contract_tests!`] declares one test per
//! case for a driver.

use std::future::Future;
use std::sync::Arc;

use computer_runtime::driver::{DriverErrorKind, Observe, Observed, VmDriver, VmSpec, VmmState};
use computer_runtime::machine::VmKind;

/// How often [`an_abandoned_start_leaves_no_vmm`] tries to abandon a `start` before giving up
/// (a real start can finish before the test sees its VMM).
const ABANDON_ATTEMPTS: usize = 5;

/// A driver under test, plus what only that driver can do.
pub trait Rig {
    /// The driver.
    type Driver: VmDriver + Observe + 'static;
    /// The driver every case of this rig runs against.
    fn driver(&self) -> Arc<Self::Driver>;
    /// Image the VMs boot from.
    fn image(&self) -> String;
    /// Makes calls slow enough to abandon until [`Rig::speed_up`].
    fn slow_down(&self);
    /// Undoes [`Rig::slow_down`].
    fn speed_up(&self);
    /// Returns once a `start` of `vm` in flight has a VMM to abandon, with the VMM's pid when
    /// the driver runs processes.
    fn mid_call(&self, vm: &VmSpec) -> impl Future<Output = Option<u32>>;
    /// Asserts the VMM of an abandoned call is gone.
    fn assert_gone(&self, pid: Option<u32>) -> impl Future<Output = ()>;
}

/// A fresh VM on `rig`'s image.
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

/// Starts `vm` and returns its volume id.
async fn started<D: VmDriver + Observe>(d: &D, vm: &VmSpec) -> String {
    d.start(vm).await.unwrap();
    let up = seen(d, vm).await;
    assert_eq!(up.vmm, VmmState::Running);
    up.volume_id.expect("a started VM has a volume")
}

/// Asserts `vm` runs from a local volume `volume`, with no snapshot and nothing archived.
async fn assert_running<D: Observe>(d: &D, vm: &VmSpec, volume: &str) {
    let o = seen(d, vm).await;
    assert_eq!(
        (o.vmm, o.snapshot, o.archived),
        (VmmState::Running, false, false),
        "{o:?}"
    );
    assert_eq!(o.volume_id.as_deref(), Some(volume));
}

/// `start` creates the volume once and is idempotent.
pub async fn start_is_idempotent_and_creates_a_volume<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    assert_eq!(seen(&*d, &vm).await, Observed::default());
    let volume = started(&*d, &vm).await;
    d.start(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

/// `pause` and `resume` are idempotent and keep the volume.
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

/// `hibernate` leaves a snapshot and no VMM; `restore` runs again, consumes the snapshot and
/// keeps the volume. Both are idempotent.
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

/// A hibernated VM archives (idempotently) with its snapshot; `restore_archived` brings it back
/// running with the same volume, and is idempotent.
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

/// Retiring (stop, then archive without a snapshot) and `restore_archived` cold-boot the VM with
/// the same volume.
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

/// `reset` of a running VM rebuilds it with the same volume.
pub async fn reset_from_running_keeps_the_volume<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    d.reset(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

/// `reset` of an archived VM fetches its volume back and runs.
pub async fn reset_from_archived_keeps_the_volume<R: Rig>(rig: &R) {
    let (d, vm) = (rig.driver(), spec(rig));
    let volume = started(&*d, &vm).await;
    d.stop(&vm).await.unwrap();
    d.archive(&vm).await.unwrap();
    d.reset(&vm).await.unwrap();
    assert_running(&*d, &vm, &volume).await;
    d.stop(&vm).await.unwrap();
}

/// `stop` succeeds on a VM never started, is idempotent and keeps the volume.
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

/// Restore without a snapshot, archive with a VMM and `restore_archived` with nothing archived
/// fail and change nothing; the last fails as [`DriverErrorKind::NothingArchived`].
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

/// A `start` abandoned once its VMM exists leaves no VMM behind.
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

/// Declares one `async` test per contract case, each under `#[$test]` (e.g. `tokio::test`)
/// and against the rig `$rig` evaluates to (inside the test, so it may `.await`).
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
