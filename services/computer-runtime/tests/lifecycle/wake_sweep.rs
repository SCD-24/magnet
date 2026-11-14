//! The idle loop's wakes: a timer fires at its deadline by the host clock even on a frozen VM and
//! never holds it; a program wake holds its VM and fires when the program exits or its deadline
//! passes; an unfinished task defers a fire; a cold boot only marks program wakes, which a later
//! scan fires as `vm_restarted` under the same deferral; a Stop or the agent leaving drops wakes
//! without an event; a wake fires exactly once.

use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemWakes;
use computer_runtime::wake::{FiredReason, WakeKind};
use serde_json::json;
use tonic::Code;

use crate::common::actions::{start_web, Env, TASK};
use crate::common::{shared, Fixture, AGENT, USER};
use crate::wake_actions::{register, wake_env};

const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};
/// The minutes of every wake here: long after the idle timer runs out.
const MINUTES: i64 = 30;
const SECS_PER_MINUTE: i64 = 60;

async fn tick(e: &Env<Fixture>) -> usize {
    e.lifecycle.idle_tick(&TIMERS).await
}

fn advance_to(e: &Env<Fixture>, at: i64) {
    e.f.clock.advance(at - e.f.clock.now_secs());
}

fn state_of(e: &Env<Fixture>) -> VmState {
    e.f.store.rows()[0].state
}

/// Registers a wake of [`MINUTES`] (on `program` when given); its id and deadline.
async fn registered(e: &Env<Fixture>, program: Option<&str>) -> (String, i64) {
    let mut args = json!({ "note": "n", "timeout_minutes": MINUTES });
    if let Some(p) = program {
        args["program"] = json!(p);
    }
    let deadline = e.f.clock.now_secs() + MINUTES * SECS_PER_MINUTE;
    (register(e, args).await, deadline)
}

/// `(wake id, reason, fired_at)` of every fired wake.
fn fired(wakes: &MemWakes) -> Vec<(String, FiredReason, i64)> {
    let events = wakes.events().into_iter();
    events.map(|f| (f.wake.id, f.reason, f.fired_at)).collect()
}

/// An env with web running and a program wake on it.
async fn program_wake() -> (Env<Fixture>, Arc<MemWakes>, String, i64) {
    let (e, wakes) = wake_env();
    start_web(&e).await;
    let (id, deadline) = registered(&e, Some("web")).await;
    (e, wakes, id, deadline)
}

#[tokio::test]
async fn a_timer_fires_once_at_its_deadline_on_a_frozen_vm_and_never_holds_it() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused, "a timer holds nothing");
    advance_to(&e, deadline - 1);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    advance_to(&e, deadline);
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline)]);
    assert_eq!(wakes.events()[0].wake.kind, WakeKind::Timer);
    assert_eq!(state_of(&e), VmState::Paused, "firing does not wake the VM");
}

#[tokio::test]
async fn a_program_wake_holds_its_vm_and_fires_when_the_program_exits() {
    let (e, wakes, id, _) = program_wake().await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running, "held");
    e.desktops.exit_programs(AGENT);
    let now = e.f.clock.now_secs();
    assert_eq!(tick(&e).await, 1, "fired, then nothing holds");
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, now)]);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn a_program_wake_times_out_at_its_deadline_and_holds_no_longer() {
    let (e, wakes, id, deadline) = program_wake().await;
    advance_to(&e, deadline - 1);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(fired(&wakes), []);
    advance_to(&e, deadline);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(fired(&wakes), [(id, FiredReason::Timeout, deadline)]);
    assert_eq!(state_of(&e), VmState::Paused);
}

#[tokio::test]
async fn an_unfinished_task_defers_the_fire_until_it_is_done() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    e.programs.set_unfinished(AGENT, true);
    advance_to(&e, deadline + 1);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    e.programs.set_unfinished(AGENT, false);
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline + 1)]);
}

/// Cold-boots the VM by a reset.
async fn cold_boot(e: &Env<Fixture>) {
    e.lifecycle.reset(&shared(USER)).await.unwrap();
}

#[tokio::test]
async fn a_cold_boot_marks_program_wakes_the_next_scan_fires_as_vm_restarted_and_keeps_timers() {
    let (e, wakes, program, _) = program_wake().await;
    let (timer, timer_deadline) = registered(&e, None).await;
    cold_boot(&e).await;
    assert_eq!(fired(&wakes), [], "a cold boot fires nothing itself");
    let now = e.f.clock.now_secs();
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(program, FiredReason::VmRestarted, now)]);
    let pending = e.lifecycle.list_wakes(USER, None).await.unwrap();
    assert_eq!(pending.iter().map(|w| &w.id).collect::<Vec<_>>(), [&timer]);
    advance_to(&e, timer_deadline);
    tick(&e).await;
    let timer_fire = (timer, FiredReason::Condition, timer_deadline);
    assert_eq!(fired(&wakes)[1..], [timer_fire]);
}

#[tokio::test]
async fn a_cold_boot_during_an_unfinished_task_fires_vm_restarted_only_once_it_is_done() {
    let (e, wakes, program, _) = program_wake().await;
    e.programs.set_unfinished(AGENT, true);
    cold_boot(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [], "deferred");
    e.programs.set_unfinished(AGENT, false);
    let now = e.f.clock.now_secs();
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(program, FiredReason::VmRestarted, now)]);
}

#[tokio::test]
async fn a_cold_boot_after_a_stop_drops_the_program_wake_without_an_event() {
    let (e, wakes, _, _) = program_wake().await;
    wakes.set_task_cancelled(TASK, true);
    cold_boot(&e).await;
    let now = e.f.clock.now_secs();
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    let ended = wakes.wakes().remove(0).1;
    assert_eq!(ended, Some((now, "cancelled".to_owned())));
}

#[tokio::test]
async fn a_program_wake_marked_by_a_cold_boot_no_longer_holds_its_vm() {
    let (e, wakes, _, _) = program_wake().await;
    wakes.fail_events(true);
    cold_boot(&e).await;
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1);
    assert_eq!(state_of(&e), VmState::Paused);
    let marked = wakes.wakes().remove(0);
    assert_eq!(marked.1, None, "still pending, its fire failed");
    assert!(marked.0.restarted_at > 0);
}

#[tokio::test]
async fn a_restart_counts_a_pending_program_wake_as_a_running_program() {
    let (e, wakes, _, _) = program_wake().await;
    e.desktops.exit_programs(AGENT);
    let refused = e.lifecycle.restart_to_apply(USER, AGENT, false).await;
    let refused = refused.unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::FailedPrecondition, "restart_programs_running")
    );
    e.lifecycle
        .restart_to_apply(USER, AGENT, true)
        .await
        .unwrap();
    assert_eq!(fired(&wakes), [], "marked, not fired");
    tick(&e).await;
    assert_eq!(fired(&wakes)[0].1, FiredReason::VmRestarted);
}

#[tokio::test]
async fn a_stop_of_the_registering_task_drops_its_wakes_without_an_event() {
    let (e, wakes, _, deadline) = program_wake().await;
    wakes.set_task_cancelled(TASK, true);
    let now = e.f.clock.now_secs();
    tick(&e).await;
    let ended = wakes.wakes().remove(0).1;
    assert_eq!(ended, Some((now, "cancelled".to_owned())));
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 1, "a dropped wake holds nothing");
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
}

#[tokio::test]
async fn an_agent_that_must_leave_loses_its_wakes_without_an_event() {
    let (e, wakes) = wake_env();
    let (_, deadline) = registered(&e, None).await;
    e.programs.set_should_stop(AGENT, true);
    tick(&e).await;
    assert_eq!(wakes.wakes().remove(0).1.unwrap().1, "cancelled");
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
}

#[tokio::test]
async fn a_failed_fire_is_retried_by_the_next_scan_and_fires_once() {
    let (e, wakes) = wake_env();
    let (id, deadline) = registered(&e, None).await;
    wakes.fail_events(true);
    advance_to(&e, deadline);
    tick(&e).await;
    assert_eq!(fired(&wakes), []);
    wakes.fail_events(false);
    tick(&e).await;
    tick(&e).await;
    assert_eq!(fired(&wakes), [(id, FiredReason::Condition, deadline)]);
}

#[tokio::test]
async fn an_unreadable_wake_store_holds_a_running_vm() {
    let (e, wakes, _, _) = program_wake().await;
    wakes.fail_reads(true);
    e.f.clock.advance(TIMERS.pause_after);
    assert_eq!(tick(&e).await, 0);
    assert_eq!(state_of(&e), VmState::Running);
}
