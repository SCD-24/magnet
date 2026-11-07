//! `Lifecycle::execute_action` against a VM that is not RUNNING: the runtime wakes it and waits
//! for RUNNING before it claims the decision, so a VM that is not ready consumes nothing (fake
//! VM + desktop drivers, in-memory stores, paused tokio time).
mod common;

use std::time::Duration;

use common::actions::{args, refusal, request, run, run_outcome, timed_env, Env, DECISION, TOOL};
use common::{shared, TimedFixture, AGENT, T0, USER};
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS;
use computer_runtime::control::Action;
use computer_runtime::execute::{input_of, Outcome, EVENT_EXECUTED};
use computer_runtime::machine::VmState;
use tonic::Code;

/// A timed env whose shared VM ran and was put to sleep `sleeps` times.
async fn asleep(claim_timeout: i64, sleeps: usize) -> Env<TimedFixture> {
    let e = timed_env(claim_timeout);
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    for _ in 0..sleeps {
        e.lifecycle.sleep(&shared(USER)).await.unwrap();
    }
    e
}

async fn state(e: &Env<TimedFixture>) -> VmState {
    e.lifecycle.status(&shared(USER)).await.unwrap().state
}

/// Yields until a driver call holds the shared VM's claim.
async fn claimed(e: &Env<TimedFixture>) {
    while e
        .lifecycle
        .status(&shared(USER))
        .await
        .unwrap()
        .pending
        .is_none()
    {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_sleeping_computer_is_woken_before_the_action() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 1).await;
    assert_eq!(state(&e).await, VmState::Paused);
    run(&e, &request()).await.unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.f.driver.count("resume"), 1);
}

#[tokio::test(start_paused = true)]
async fn a_hibernated_computer_is_restored_before_the_action() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 2).await;
    assert_eq!(state(&e).await, VmState::Hibernated);
    run(&e, &request()).await.unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.f.driver.count("restore"), 1);
}

#[tokio::test(start_paused = true)]
async fn an_action_waits_for_a_wake_already_in_flight() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 1).await;
    e.f.driver.set_delay(Duration::from_secs(10));
    let lifecycle = e.lifecycle.clone();
    let wake = tokio::spawn(async move { lifecycle.ensure_running(&shared(USER)).await });
    claimed(&e).await;
    run(&e, &request()).await.unwrap();
    assert_eq!(wake.await.unwrap().unwrap().state, VmState::Running);
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.f.driver.count("resume"), 1);
}

#[tokio::test(start_paused = true)]
async fn a_wake_slower_than_the_claim_timeout_answers_vm_not_ready_and_keeps_the_decision() {
    let e = asleep(12, 1).await;
    // Longer than the 12 s budget, shorter than the driver deadline (3 claim timeouts).
    e.f.driver.set_delay(Duration::from_secs(20));
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "vm_not_ready");
    assert_eq!(refusal(&e).len(), 0);
    assert_eq!(e.actions.events().len(), 0);
    assert_eq!(e.actions.status_of(DECISION), None);
    assert_eq!(e.desktops.inputs().len(), 0);

    e.f.driver.set_delay(Duration::ZERO);
    tokio::time::sleep(Duration::from_secs(10)).await;
    run(&e, &request()).await.unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.f.driver.count("resume"), 1);
}

#[tokio::test(start_paused = true)]
async fn a_wake_longer_than_the_decision_ttl_does_not_expire_the_decision() {
    // The decision lives 60 s; the wake takes 90 s, within the 300 s claim timeout.
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 1).await;
    e.f.driver.set_delay(Duration::from_secs(90));
    run(&e, &request()).await.unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("executed"));
    assert_eq!(refusal(&e).len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_caller_dropped_mid_wake_leaves_the_wake_running_to_completion() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 1).await;
    e.f.driver.set_delay(Duration::from_secs(10));
    let dropped = tokio::time::timeout(Duration::from_secs(2), run(&e, &request())).await;
    assert!(dropped.is_err());
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert_eq!(state(&e).await, VmState::Running);
    assert_eq!(e.f.driver.count("resume"), 1);
    assert_eq!(e.actions.status_of(DECISION), None);
    assert_eq!(e.desktops.inputs().len(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_action_on_a_busy_computer_waits_for_the_sleep_then_wakes_it() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 0).await;
    e.f.driver.set_delay(Duration::from_secs(10));
    let lifecycle = e.lifecycle.clone();
    let sleep = tokio::spawn(async move { lifecycle.sleep(&shared(USER)).await });
    claimed(&e).await;
    assert_eq!(
        e.lifecycle
            .ensure_running(&shared(USER))
            .await
            .unwrap_err()
            .message(),
        "vm_busy"
    );
    run(&e, &request()).await.unwrap();
    assert_eq!(sleep.await.unwrap().unwrap().state, VmState::Paused);
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.f.driver.count("pause"), 1);
    assert_eq!(e.f.driver.count("resume"), 1);
}

#[tokio::test(start_paused = true)]
async fn a_replay_on_a_failed_computer_answers_from_the_record_without_touching_it() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 0).await;
    run(&e, &request()).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    e.f.driver.fail_on("resume");
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();
    assert_eq!(state(&e).await, VmState::Failed);
    let calls = e.f.driver.calls().len();
    let summary = e.actions.summary_of(DECISION).unwrap();
    assert_eq!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Replayed(summary)
    );
    assert_eq!(e.f.driver.calls().len(), calls);
    assert_eq!(state(&e).await, VmState::Failed);
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_replay_on_a_sleeping_computer_leaves_it_asleep() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 0).await;
    run(&e, &request()).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert!(matches!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Replayed(_)
    ));
    assert_eq!(state(&e).await, VmState::Paused);
    assert_eq!(e.f.driver.count("resume"), 0);
}

#[tokio::test(start_paused = true)]
async fn a_caller_dropped_after_the_claim_still_finishes_and_audits_the_action() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 0).await;
    e.desktops.set_input_delay(Duration::from_secs(10));
    let dropped = tokio::time::timeout(Duration::from_secs(2), run(&e, &request())).await;
    assert!(dropped.is_err());
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("started"));
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("executed"));
    assert_eq!(e.desktops.inputs().len(), 1);
    let events = e.actions.events();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event_type, EVENT_EXECUTED);
    assert_eq!(events[1].event_type, "tool.outcome");
}

#[tokio::test(start_paused = true)]
async fn a_take_over_during_a_slow_wake_refuses_the_action() {
    let e = asleep(DEFAULT_VM_CLAIM_TIMEOUT_SECS, 1).await;
    e.f.driver.set_delay(Duration::from_secs(10));
    let (lifecycle, req) = (e.lifecycle.clone(), request());
    let input = input_of(TOOL, &args()).unwrap();
    let action = tokio::spawn(async move { lifecycle.execute_action(&req, &input).await });
    claimed(&e).await;
    e.lifecycle
        .control
        .apply(USER, AGENT, Action::TakeOver, None)
        .await
        .unwrap();
    let err = action.await.unwrap().unwrap_err();
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(refusal(&e), ["control_held_by_user"]);
    // The refusal is dated when it was made, after the 10 s wake, not when the call arrived.
    assert!(e.actions.events()[0].at >= T0 + 10);
    assert_eq!(e.actions.status_of(DECISION), None);
    assert_eq!(e.desktops.inputs().len(), 0);
}
