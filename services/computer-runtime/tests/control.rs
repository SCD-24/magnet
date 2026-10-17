//! The control lock through the lifecycle: gating the VM daemon, handoff and expiry.
mod common;

use std::sync::Arc;

use common::{isolated, Fixture, AGENT, USER};
use computer_runtime::control::{Action, ControlError, ControlState, LockStore, MemLockStore};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::lifecycle::Lifecycle;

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
