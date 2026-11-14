//! A RUNNING VM off the target image is never reset because it is used: the idle loop moves it
//! onto the target once it has been quiet for `IMAGE_MOVE_QUIET_SECS` and a restart would hurt no
//! work on it. `RestartToApply` and `Reset` move it at once.

use std::sync::Arc;

use computer_runtime::config::IdleTimers;
use computer_runtime::control::{Action, LockStore};
use computer_runtime::lifecycle::{Lifecycle, IMAGE_MOVE_QUIET_SECS};
use computer_runtime::machine::VmState;
use computer_runtime::settings::Change;
use computer_runtime::store::VmRow;

use crate::common::actions::{env, Env};
use crate::common::{isolated, Fixture, AGENT, USER};
use crate::image::TARGET;
use crate::wake_sleep::syncs;

/// A lifecycle over `e`'s stores, driver and clock whose target image is [`TARGET`].
fn retargeted(e: &Env<Fixture>) -> Lifecycle {
    Lifecycle::new(
        e.f.store.clone(),
        e.f.driver.clone(),
        e.f.clock.clone(),
        TARGET.into(),
    )
    .with_settings(e.f.store.clone())
    .with_desktops(e.desktops.clone())
    .with_locks(e.locks.clone() as Arc<dyn LockStore>)
    .with_programs(e.programs.clone())
}

/// `AGENT`'s isolated VM, RUNNING on digest `digest-a`.
async fn running_vm(e: &Env<Fixture>) -> VmRow {
    let change = Change {
        isolated: true,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();
    e.f.driver.set_image_digest(Some("digest-a"));
    e.lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap()
}

fn row(e: &Env<Fixture>) -> VmRow {
    e.f.store.rows().remove(0)
}

#[tokio::test]
async fn a_running_vm_on_a_rebuilt_image_is_used_as_it_is() {
    let e = env();
    let vm = running_vm(&e).await;
    e.f.driver.set_image_digest(Some("digest-b"));

    let used = e.lifecycle.ensure_running(&isolated(USER, AGENT)).await;
    let used = used.unwrap();
    assert_eq!((used.id, used.state), (vm.id, VmState::Running));
    assert_eq!(used.image_digest.as_deref(), Some("digest-a"));
    assert_eq!(e.f.driver.count("reset"), 0);
}

#[tokio::test]
async fn a_rebuilt_image_waits_for_an_unfinished_task_then_moves_once_quiet() {
    let e = env();
    running_vm(&e).await;
    e.f.driver.set_image_digest(Some("digest-b"));
    e.programs.set_unfinished(AGENT, true);
    let timers = IdleTimers::default();

    e.f.clock.advance(IMAGE_MOVE_QUIET_SECS);
    assert_eq!(e.lifecycle.idle_tick(&timers).await, 0);
    assert_eq!(e.f.driver.count("reset"), 0, "a task is unfinished");

    e.programs.set_unfinished(AGENT, false);
    assert_eq!(e.lifecycle.idle_tick(&timers).await, 1);
    let moved = row(&e);
    assert_eq!((moved.state, moved.pending), (VmState::Running, None));
    assert_eq!(moved.image_digest.as_deref(), Some("digest-b"));
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test]
async fn a_running_vm_on_an_old_version_moves_to_the_target_once_quiet() {
    let e = env();
    let vm = running_vm(&e).await;
    let target = retargeted(&e);
    let timers = IdleTimers::default();

    target.ensure_running(&isolated(USER, AGENT)).await.unwrap();
    e.f.clock.advance(IMAGE_MOVE_QUIET_SECS - 1);
    assert_eq!(target.idle_tick(&timers).await, 0, "not quiet yet");
    assert_eq!(row(&e).image_version, vm.image_version);

    e.f.clock.advance(1);
    assert_eq!(target.idle_tick(&timers).await, 1);
    let moved = row(&e);
    assert_eq!((moved.id, moved.state), (vm.id, VmState::Running));
    assert_eq!(moved.image_version, TARGET);
    assert_eq!(e.f.driver.count("reset"), 1);
    assert_eq!(target.idle_tick(&timers).await, 0, "moved once");
}

#[tokio::test]
async fn restart_and_reset_move_the_vm_to_the_target() {
    let e = env();
    running_vm(&e).await;
    let restarted = retargeted(&e)
        .restart_to_apply(USER, AGENT, false)
        .await
        .unwrap();
    assert_eq!(restarted.image_version, TARGET);

    let e = env();
    running_vm(&e).await;
    let reset = retargeted(&e).reset(&isolated(USER, AGENT)).await.unwrap();
    assert_eq!(reset.image_version, TARGET);
}

#[tokio::test]
async fn an_input_hold_stops_the_quiet_move_until_it_is_released() {
    let e = env();
    let vm = running_vm(&e).await;
    e.f.driver.set_image_digest(Some("digest-b"));
    let control = &e.lifecycle.control;
    control
        .apply(USER, AGENT, Action::TakeOver, None)
        .await
        .unwrap();
    let timers = IdleTimers::default();

    e.f.clock.advance(IMAGE_MOVE_QUIET_SECS);
    assert_eq!(e.lifecycle.idle_tick(&timers).await, 0, "input is held");
    let held = row(&e);
    assert_eq!(
        (held.id.as_str(), held.state),
        (vm.id.as_str(), VmState::Running)
    );
    assert_eq!(held.image_digest.as_deref(), Some("digest-a"));
    assert_eq!(e.f.driver.count("reset"), 0);

    control
        .apply(USER, AGENT, Action::HandBack, None)
        .await
        .unwrap();
    assert_eq!(e.lifecycle.idle_tick(&timers).await, 1);
    assert_eq!(row(&e).image_digest.as_deref(), Some("digest-b"));
    assert_eq!(e.f.driver.count("reset"), 1);
}

/// The quiet move of a RUNNING VM onto the target image flushes its guest's filesystems before
/// the reset deletes its snapshot.
#[tokio::test]
async fn the_quiet_move_of_a_running_vm_syncs_its_filesystems_first() {
    let e = env();
    running_vm(&e).await;
    e.f.driver.set_image_digest(Some("digest-b"));

    e.f.clock.advance(IMAGE_MOVE_QUIET_SECS);
    assert_eq!(e.lifecycle.idle_tick(&IdleTimers::default()).await, 1);

    assert_eq!(syncs(&e.desktops), 1);
    assert_eq!(e.f.driver.count("reset"), 1);
}
