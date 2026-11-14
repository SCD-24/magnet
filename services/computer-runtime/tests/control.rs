//! The control lock through the lifecycle: gating the VM daemon, handoff and expiry.
mod common;

use std::sync::Arc;

use common::actions::{self as act, refusal, request, run, run_tool, TOOL};
use common::actions::{signed_request, Call};
use common::{isolated, shared, Fixture, AGENT, USER};
use computer_runtime::control::{
    Action, ControlError, ControlState, LockStore, MemLockStore, IDLE_SECS, VIEWER_GONE_SECS,
    WARN_AHEAD_SECS,
};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::execute::input_of;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;

struct Env {
    f: Fixture,
    desktops: Arc<FakeDesktopDriver>,
    locks: Arc<MemLockStore>,
    lifecycle: Arc<Lifecycle>,
}

async fn env() -> Env {
    let f = Fixture::new();
    let desktops = Arc::new(FakeDesktopDriver::new());
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            common::IMAGE.into(),
        )
        .with_desktops(desktops.clone())
        .with_locks(locks.clone() as Arc<dyn LockStore>),
    );
    lifecycle
        .ensure_running(&isolated(USER, AGENT))
        .await
        .unwrap();
    lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap();
    Env {
        f,
        desktops,
        locks,
        lifecycle,
    }
}

fn gates(e: &Env) -> Vec<bool> {
    e.desktops
        .calls()
        .iter()
        .filter(|c| c.op == "set_control")
        .map(|c| c.held_by_user)
        .collect()
}

#[tokio::test]
async fn taking_over_gates_the_daemon_and_handing_back_opens_it() {
    let e = env().await;
    let c = &e.lifecycle.control;
    let row = c
        .apply(USER, AGENT, Action::TakeOver, Some(0))
        .await
        .unwrap();
    assert_eq!((row.state, row.version), (ControlState::User, 1));
    assert_eq!(gates(&e), [true]);
    let row = c
        .apply(USER, AGENT, Action::HandBack, Some(1))
        .await
        .unwrap();
    assert_eq!((row.state, row.version), (ControlState::Agent, 2));
    assert_eq!(gates(&e), [true, false]);
}

#[tokio::test]
async fn a_stale_version_conflicts_and_changes_nothing() {
    let e = env().await;
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    let err = c
        .apply(USER, AGENT, Action::HandBack, Some(0))
        .await
        .unwrap_err();
    assert!(matches!(err, ControlError::Conflict(r) if r.state == ControlState::User));
    assert_eq!(gates(&e), [true]);
}

#[tokio::test]
async fn an_agent_that_is_not_the_users_cannot_be_taken_over() {
    let e = env().await;
    let err = e
        .lifecycle
        .control
        .apply("01ARZ3NDEKTSV4RRFFQ69G5FB1", AGENT, Action::TakeOver, None)
        .await
        .unwrap_err();
    assert_eq!(err, ControlError::AgentNotOwned);
}

#[tokio::test]
async fn the_agent_asks_and_the_user_takes_over_or_declines() {
    let e = env().await;
    let c = &e.lifecycle.control;
    let row = c.apply(USER, AGENT, Action::Request, None).await.unwrap();
    assert_eq!(row.state, ControlState::Requested);
    assert!(
        gates(&e).iter().all(|g| !g),
        "a request does not gate the agent"
    );
    let row = c.apply(USER, AGENT, Action::HandBack, None).await.unwrap();
    assert_eq!(row.state, ControlState::Agent);
    c.apply(USER, AGENT, Action::Request, None).await.unwrap();
    let row = c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    assert_eq!(row.state, ControlState::User);
    assert_eq!(gates(&e).last(), Some(&true));
    let err = c
        .apply(USER, AGENT, Action::Request, None)
        .await
        .unwrap_err();
    assert_eq!(err, ControlError::Invalid(ControlState::User));
}

#[tokio::test]
async fn an_idle_user_hold_lapses_back_to_the_agent() {
    let e = env().await;
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    e.f.clock.advance(4 * 60 + 30);
    assert_eq!(c.tick().await, 1, "the warning is reported");
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);
    assert!(e
        .locks
        .events()
        .iter()
        .any(|ev| ev.reason == "idle_warning"));
    e.f.clock.advance(31);
    assert_eq!(c.tick().await, 1);
    let row = c.get(USER, AGENT).await.unwrap();
    assert_eq!(row.state, ControlState::Agent);
    assert_eq!(gates(&e), [true, false]);
    let last = e.locks.events().pop().unwrap();
    assert_eq!(
        (last.to, last.reason.as_str()),
        (ControlState::Agent, "idle_timeout")
    );
}

#[tokio::test]
async fn activity_keeps_the_hold_and_losing_the_last_viewer_starts_a_grace_period() {
    let e = env().await;
    let c = &e.lifecycle.control;
    c.viewer_opened(USER, AGENT).await;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    e.f.clock.advance(4 * 60);
    c.activity(USER, AGENT).await;
    e.f.clock.advance(2 * 60);
    assert_eq!(c.tick().await, 0);
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);

    c.viewer_closed(USER, AGENT).await;
    assert_eq!(
        c.get(USER, AGENT).await.unwrap().state,
        ControlState::HandoffPending
    );
    assert_eq!(
        gates(&e),
        [true, true],
        "the agent stays blocked in the grace period"
    );
    c.viewer_opened(USER, AGENT).await;
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);
    c.viewer_closed(USER, AGENT).await;
    e.f.clock.advance(61);
    assert_eq!(c.tick().await, 1);
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::Agent);
    assert_eq!(gates(&e).last(), Some(&false));
}

/// The last `computer.control_changed` event: whom it handed the lock to, and why.
fn last_change(e: &Env) -> (ControlState, String) {
    let ev = e.locks.events().pop().unwrap();
    (ev.to, ev.reason)
}

#[tokio::test]
async fn each_way_back_hands_the_lock_to_the_agent_with_its_reason() {
    let e = env().await;
    let c = &e.lifecycle.control;
    let back = |reason: &str| (ControlState::Agent, reason.to_string());

    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    c.apply(USER, AGENT, Action::HandBack, None).await.unwrap();
    assert_eq!(last_change(&e), back("hand_back"));

    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    e.f.clock.advance(IDLE_SECS - WARN_AHEAD_SECS);
    assert_eq!(c.tick().await, 1);
    assert_eq!(last_change(&e), (ControlState::User, "idle_warning".into()));
    e.f.clock.advance(WARN_AHEAD_SECS);
    assert_eq!(c.tick().await, 1);
    assert_eq!(last_change(&e), back("idle_timeout"));

    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    c.viewer_opened(USER, AGENT).await;
    c.viewer_closed(USER, AGENT).await;
    e.f.clock.advance(VIEWER_GONE_SECS);
    assert_eq!(c.tick().await, 1);
    assert_eq!(last_change(&e), back("viewer_gone_timeout"));
    assert_eq!(gates(&e), [true, false, true, false, true, true, false]);
}

#[tokio::test]
async fn a_tab_closed_or_a_failed_hand_back_is_returned_to_the_agent_by_the_timeouts() {
    let e = env().await;
    let c = &e.lifecycle.control;
    // A tab closed without handing back: the viewer is gone.
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    c.viewer_opened(USER, AGENT).await;
    c.viewer_closed(USER, AGENT).await;
    e.f.clock.advance(VIEWER_GONE_SECS);
    assert_eq!(c.tick().await, 1);
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::Agent);

    // A hand back that fails (here on a stale version) leaves the hold to the idle timeout.
    let held = c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    c.apply(USER, AGENT, Action::HandBack, Some(held.version - 1))
        .await
        .unwrap_err();
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);
    e.f.clock.advance(IDLE_SECS);
    c.tick().await;
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::Agent);
    assert_eq!(
        last_change(&e),
        (ControlState::Agent, "idle_timeout".into())
    );
    assert_eq!(gates(&e).last(), Some(&false));
}

/// Waking does not push the hold by itself: the next `ensure_desktop` does (desktop.rs).
#[tokio::test]
async fn a_hold_survives_sleep_and_wake_and_the_next_desktop_ensure_pushes_it_again() {
    let e = env().await;
    let key = isolated(USER, AGENT);
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);
    assert_eq!(gates(&e), [true], "the wake itself pushes nothing");
    e.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    assert_eq!(gates(&e), [true, true]);
}

#[tokio::test]
async fn a_hold_survives_a_reset_and_the_next_desktop_ensure_pushes_it_again() {
    let e = env().await;
    let key = isolated(USER, AGENT);
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    e.lifecycle.reset(&key).await.unwrap();
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);
    assert_eq!(gates(&e), [true], "the reset itself pushes nothing");
    e.lifecycle.ensure_desktop(&key, AGENT).await.unwrap();
    assert_eq!(gates(&e), [true, true]);
}

/// FINDING: a restart is refused during a hold (restart.rs `check_restart`), so it never needs a
/// re-push.
#[tokio::test]
async fn a_restart_is_refused_while_the_user_holds_the_lock() {
    let e = act::env();
    run_tool(&e, TOOL, act::args()).await.unwrap();
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    let err = e
        .lifecycle
        .restart_to_apply(USER, AGENT, false)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "restart_input_held");
    assert_eq!(c.get(USER, AGENT).await.unwrap().state, ControlState::User);
}

/// FINDING: the hold is refused at the claim, before `prepare` reaches `ensure_desktop`, so an
/// agent input during a hold never re-pushes `SetControl`; the runtime check is what stops it.
#[tokio::test]
async fn a_failed_set_control_push_still_keeps_agent_input_from_the_desktop() {
    let e = act::env();
    run_tool(&e, TOOL, act::args()).await.unwrap();
    let before = e.desktops.inputs().len();
    e.desktops.fail_on("set_control");
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    for state in [ControlState::User, ControlState::HandoffPending] {
        if state == ControlState::HandoffPending {
            c.apply(USER, AGENT, Action::ViewerGone, None)
                .await
                .unwrap();
        }
        let err = run(&e, &request()).await.unwrap_err();
        assert_eq!(err.message(), "control_held_by_user", "{state:?}");
    }
    assert_eq!(
        e.desktops.inputs().len(),
        before,
        "no input reached the desktop"
    );
    assert_eq!(
        refusal(&e),
        ["control_held_by_user", "control_held_by_user"]
    );
    let pushes = e
        .desktops
        .calls()
        .iter()
        .filter(|c| c.op == "set_control")
        .count();
    assert_eq!(
        pushes, 2,
        "take over and viewer gone; the refused inputs push nothing"
    );
}

/// A second agent of `USER`, placed like `AGENT` on the user's shared VM.
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";

/// `AGENT` and `OTHER_AGENT` both have a desktop on the shared VM, and the user holds `AGENT`.
async fn shared_vm_with_agent_held() -> act::Env<Fixture> {
    let e = act::env();
    e.f.store.add_agent(USER, OTHER_AGENT);
    e.locks.add_agent(USER, OTHER_AGENT);
    run_tool(&e, TOOL, act::args()).await.unwrap();
    other_clicks(&e).await.unwrap();
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    e
}

/// `OTHER_AGENT` clicks under a fresh ALLOW decision.
#[allow(clippy::result_large_err)]
async fn other_clicks(e: &act::Env<Fixture>) -> Result<(), tonic::Status> {
    let decision_id = ulid::Ulid::generate().to_string();
    e.actions.add_decision(USER, &decision_id, act::decision());
    let call = Call {
        decision_id,
        agent_id: OTHER_AGENT.into(),
        ..Call::click()
    };
    let input = input_of(TOOL, &act::args()).unwrap();
    let req = signed_request(&call);
    e.lifecycle.execute_action(&req, &input).await.map(|_| ())
}

/// `AGENT`'s hold is still in the lock row and its input is still refused.
async fn assert_agent_still_held(e: &act::Env<Fixture>) {
    let row = e.lifecycle.control.get(USER, AGENT).await.unwrap();
    assert_eq!(row.state, ControlState::User);
    let err = run(e, &request()).await.unwrap_err();
    assert_eq!(err.message(), "control_held_by_user");
}

/// KNOWN GAP (today's behaviour): the lock is per (user, agent) and the shared VM per user, so a
/// hold on one agent neither pauses nor gates another agent on the same VM.
#[tokio::test]
async fn while_one_agent_is_held_another_agent_on_the_shared_vm_keeps_working() {
    let e = shared_vm_with_agent_held().await;
    other_clicks(&e).await.unwrap();
    let last = e.desktops.inputs().pop().unwrap();
    assert_eq!(
        last.agent_id, OTHER_AGENT,
        "the other agent's input is forwarded"
    );
    let mut rows = e.f.store.rows();
    assert_eq!(rows.len(), 1, "both agents are on one shared VM");
    let vm = rows.remove(0);
    assert_eq!((vm.kind, vm.state), (shared(USER).kind, VmState::Running));
    let other = e.lifecycle.control.get(USER, OTHER_AGENT).await.unwrap();
    assert_eq!(
        other.state,
        ControlState::Agent,
        "the other agent is not paused"
    );
    assert_agent_still_held(&e).await;
}

/// KNOWN GAP (today's behaviour): a click is not control-free, so `prepare` calls `ensure_running`,
/// whose `renew_if_due` resets the shared VM under the held agent (the later `renew_if_due` in
/// `ensure_desktop` then finds nothing due); neither call site checks a lock. restart.rs
/// `check_restart` would refuse, a renewal does not. The hold survives the reset.
#[tokio::test]
async fn another_agents_action_resets_the_shared_vm_for_renewal_during_a_hold() {
    let e = shared_vm_with_agent_held().await;
    let id = e.f.store.rows()[0].id.clone();
    e.f.driver.set_renewal_due(&id);
    other_clicks(&e).await.unwrap();
    let resets = e.f.driver.count("reset");
    assert_eq!(resets, 1, "the shared VM was reset during the hold");
    assert_agent_still_held(&e).await;
}

#[tokio::test]
async fn restarting_a_desktop_pushes_a_user_hold_again() {
    let e = env().await;
    e.lifecycle
        .control
        .apply(USER, AGENT, Action::TakeOver, None)
        .await
        .unwrap();
    e.lifecycle
        .ensure_desktop(&isolated(USER, AGENT), AGENT)
        .await
        .unwrap();
    assert_eq!(gates(&e), [true, true]);
}
