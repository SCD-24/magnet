//! Fixtures for `Lifecycle::execute_action`: one ALLOW decision for a click, a fake desktop,
//! in-memory action and lock stores.

use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS;
use computer_runtime::control::{LockStore, MemLockStore};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::driver::FakeDriver;
use computer_runtime::execute::{
    hash_of, input_of, ActionRequest, ActionStore, Decision, MemActions, Outcome, EVENT_REFUSED,
};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::memory::MemStore;
use serde_json::{json, Value};

use super::{Fixture, TimedFixture, AGENT, IMAGE, T0, USER};

pub const DECISION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
pub const REQUEST: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
pub const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
pub const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC3";
pub const TOOL: &str = "computer@1:click";

/// A lifecycle that executes actions, over the stores, driver and clock of `f`.
pub struct Env<F> {
    pub f: F,
    pub desktops: Arc<FakeDesktopDriver>,
    pub actions: Arc<MemActions>,
    pub locks: Arc<MemLockStore>,
    pub lifecycle: Arc<Lifecycle>,
}

pub fn args() -> Value {
    json!({ "button": "1" })
}

pub fn hash(user: &str, tool: &str, arguments: &Value) -> [u8; 32] {
    hash_of(user, AGENT, TASK, tool, "", "", arguments)
}

/// The ALLOW decision `DECISION` for `request()`.
pub fn decision() -> Decision {
    Decision {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        task_id: TASK.into(),
        request_id: Some(REQUEST.into()),
        tool_ref: Some(TOOL.into()),
        action_hash: hash(USER, TOOL, &args()).to_vec(),
        allowed: true,
        superseded: false,
        decided_at: T0,
    }
}

pub fn request() -> ActionRequest {
    ActionRequest {
        decision_id: DECISION.into(),
        request_id: REQUEST.into(),
        task_id: TASK.into(),
        user_id: USER.into(),
        agent_id: AGENT.into(),
        tool_ref: TOOL.into(),
        action_hash: hash(USER, TOOL, &args()),
    }
}

/// An `Env` over a `Fixture` (a clock that moves only when told).
pub fn env() -> Env<Fixture> {
    let f = Fixture::new();
    let (store, driver, clock) = (f.store.clone(), f.driver.clone(), f.clock.clone());
    build(f, &store, &driver, clock, DEFAULT_VM_CLAIM_TIMEOUT_SECS)
}

/// An `Env` over a `TimedFixture` (a clock on tokio time) whose claims live `secs` seconds.
pub fn timed_env(secs: i64) -> Env<TimedFixture> {
    let f = TimedFixture::with_claim_timeout(secs);
    let (store, driver, clock) = (f.store.clone(), f.driver.clone(), f.clock.clone());
    build(f, &store, &driver, clock, secs)
}

fn build<F>(
    f: F,
    store: &Arc<MemStore>,
    driver: &Arc<FakeDriver>,
    clock: Arc<dyn Clock>,
    claim_timeout: i64,
) -> Env<F> {
    let desktops = Arc::new(FakeDesktopDriver::new());
    let actions = Arc::new(MemActions::new());
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    actions.add_decision(DECISION, decision());
    let lifecycle = Arc::new(
        Lifecycle::new(store.clone(), driver.clone(), clock, IMAGE.into())
            .with_settings(store.clone())
            .with_desktops(desktops.clone())
            .with_locks(locks.clone() as Arc<dyn LockStore>)
            .with_actions(actions.clone() as Arc<dyn ActionStore>)
            .with_decision_ttl(60)
            .with_claim_timeout(claim_timeout),
    );
    Env {
        f,
        desktops,
        actions,
        locks,
        lifecycle,
    }
}

#[allow(clippy::result_large_err)]
pub async fn run_outcome<F>(e: &Env<F>, req: &ActionRequest) -> Result<Outcome, tonic::Status> {
    let input = input_of(TOOL, &args()).unwrap();
    e.lifecycle.execute_action(req, &input).await
}

#[allow(clippy::result_large_err)]
pub async fn run<F>(e: &Env<F>, req: &ActionRequest) -> Result<(), tonic::Status> {
    run_outcome(e, req).await.map(|_| ())
}

/// The reasons of every `computer.action_refused` event so far.
pub fn refusal<F>(e: &Env<F>) -> Vec<String> {
    e.actions
        .events()
        .iter()
        .filter(|ev| ev.event_type == EVENT_REFUSED)
        .map(|ev| ev.payload["reason"].as_str().unwrap().to_string())
        .collect()
}
