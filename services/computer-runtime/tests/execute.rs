//! `Lifecycle::execute_action`: the runtime re-checks the Policy Guard decision itself, so a
//! forged, stale, replayed or mismatched request executes nothing (fake VM + desktop drivers,
//! in-memory stores).
mod common;

use std::sync::Arc;

use common::{isolated, shared, Fixture, AGENT, T0, USER};
use computer_runtime::control::{Action, ControlState, LockStore, MemLockStore};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::execute::{
    hash_of, input_of, ActionRequest, ActionStore, Decision, MemActions, Outcome, EVENT_EXECUTED,
    EVENT_REFUSED,
};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::settings::Change;
use serde_json::{json, Value};
use tonic::Code;

const DECISION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
const REQUEST: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC3";
const TOOL: &str = "computer@1:click";

struct Env {
    f: Fixture,
    desktops: Arc<FakeDesktopDriver>,
    actions: Arc<MemActions>,
    locks: Arc<MemLockStore>,
    lifecycle: Arc<Lifecycle>,
}

fn args() -> Value {
    json!({ "button": "1" })
}

fn hash(user: &str, tool: &str, arguments: &Value) -> [u8; 32] {
    hash_of(user, AGENT, TASK, tool, "", "", arguments)
}

fn decision() -> Decision {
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

fn request() -> ActionRequest {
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

fn env() -> Env {
    let f = Fixture::new();
    let desktops = Arc::new(FakeDesktopDriver::new());
    let actions = Arc::new(MemActions::new());
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    actions.add_decision(DECISION, decision());
    let lifecycle = Arc::new(
        Lifecycle::new(
            f.store.clone(),
            f.driver.clone(),
            f.clock.clone(),
            common::IMAGE.into(),
        )
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone())
        .with_locks(locks.clone() as Arc<dyn LockStore>)
        .with_actions(actions.clone() as Arc<dyn ActionStore>)
        .with_decision_ttl(60),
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
async fn run_outcome(e: &Env, req: &ActionRequest) -> Result<Outcome, tonic::Status> {
    let input = input_of(TOOL, &args()).unwrap();
    e.lifecycle.execute_action(req, &input).await
}

#[allow(clippy::result_large_err)]
async fn run(e: &Env, req: &ActionRequest) -> Result<(), tonic::Status> {
    run_outcome(e, req).await.map(|_| ())
}

fn refusal(e: &Env) -> Vec<String> {
    e.actions
        .events()
        .iter()
        .filter(|ev| ev.event_type == EVENT_REFUSED)
        .map(|ev| ev.payload["reason"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn an_allowed_decision_executes_once_and_is_audited_without_arguments() {
    let e = env();
    run(&e, &request()).await.unwrap();
    let inputs = e.desktops.inputs();
    assert_eq!(inputs.len(), 1);
    assert_eq!(
        (inputs[0].kind.as_str(), inputs[0].args.clone()),
        ("click", vec!["1".to_string()])
    );
    assert_eq!(inputs[0].agent_id, AGENT);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("executed"));
    let events = e.actions.events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event_type, EVENT_EXECUTED);
    assert_eq!(events[0].user_id, USER);
    assert_eq!(events[0].payload["decision_id"], DECISION);
    assert!(events[0].payload.get("arguments").is_none());
}

#[tokio::test]
async fn replaying_an_executed_decision_answers_from_the_record_and_executes_nothing() {
    let e = env();
    assert_eq!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Executed
    );
    let summary = e.actions.summary_of(DECISION).unwrap();
    assert!(!summary.contains("button"));
    for _ in 0..3 {
        assert_eq!(
            run_outcome(&e, &request()).await.unwrap(),
            Outcome::Replayed(summary.clone())
        );
    }
    assert_eq!(e.desktops.inputs().len(), 1);
    // The replay appends nothing: still the one executed event.
    assert_eq!(e.actions.events().len(), 1);
    assert_eq!(refusal(&e).len(), 0);
}

#[tokio::test]
async fn a_replay_still_succeeds_after_the_decision_expired_or_the_user_took_over() {
    let e = env();
    run(&e, &request()).await.unwrap();
    e.f.clock.advance(600);
    e.lifecycle
        .control
        .apply(USER, AGENT, Action::TakeOver, None)
        .await
        .unwrap();
    assert!(matches!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Replayed(_)
    ));
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn a_mismatching_replay_is_refused_not_answered() {
    let e = env();
    run(&e, &request()).await.unwrap();
    let mut r = request();
    r.action_hash = hash(USER, TOOL, &json!({ "button": "3" }));
    assert_eq!(
        run(&e, &r).await.unwrap_err().message(),
        "decision_mismatch"
    );
    let mut r = request();
    r.user_id = OTHER_USER.into();
    assert_eq!(
        run(&e, &r).await.unwrap_err().message(),
        "decision_not_found"
    );
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn a_superseded_decision_is_refused_as_expired() {
    let e = env();
    e.actions.add_decision(
        DECISION,
        Decision {
            superseded: true,
            ..decision()
        },
    );
    assert_eq!(
        run(&e, &request()).await.unwrap_err().message(),
        "decision_expired"
    );
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(e.actions.status_of(DECISION), None);
}

#[tokio::test]
async fn concurrent_calls_with_one_decision_execute_exactly_once() {
    let e = Arc::new(env());
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let e = e.clone();
        tasks.push(tokio::spawn(
            async move { run_outcome(&e, &request()).await },
        ));
    }
    let mut ran = 0;
    for t in tasks {
        match t.await.unwrap() {
            Ok(Outcome::Executed) => ran += 1,
            Ok(Outcome::Replayed(_)) => {}
            Err(s) => assert_eq!(s.message(), "decision_used"),
        }
    }
    assert_eq!(ran, 1);
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn unknown_foreign_and_non_allow_decisions_are_refused() {
    let e = env();
    let mut missing = request();
    missing.decision_id = "01ARZ3NDEKTSV4RRFFQ69G5FC9".into();
    assert_eq!(
        run(&e, &missing).await.unwrap_err().message(),
        "decision_not_found"
    );
    // Another user's id never sees this user's decision.
    let mut foreign = request();
    foreign.user_id = OTHER_USER.into();
    assert_eq!(
        run(&e, &foreign).await.unwrap_err().message(),
        "decision_not_found"
    );
    let ask = "01ARZ3NDEKTSV4RRFFQ69G5FCA";
    e.actions.add_decision(
        ask,
        Decision {
            allowed: false,
            ..decision()
        },
    );
    let mut r = request();
    r.decision_id = ask.into();
    assert_eq!(
        run(&e, &r).await.unwrap_err().message(),
        "decision_not_allowed"
    );
    assert_eq!(e.desktops.inputs().len(), 0);
}

#[tokio::test]
async fn an_expired_decision_is_refused() {
    let e = env();
    e.f.clock.advance(61);
    assert_eq!(
        run(&e, &request()).await.unwrap_err().message(),
        "decision_expired"
    );
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(refusal(&e), ["decision_expired"]);
}

#[tokio::test]
async fn a_decision_at_the_age_limit_still_executes() {
    let e = env();
    e.f.clock.advance(60);
    run(&e, &request()).await.unwrap();
}

#[tokio::test]
async fn any_mismatch_with_the_decision_is_refused() {
    let e = env();
    let mut cases: Vec<ActionRequest> = Vec::new();
    let mut r = request();
    r.agent_id = "01ARZ3NDEKTSV4RRFFQ69G5FCB".into();
    cases.push(r);
    let mut r = request();
    r.task_id = "01ARZ3NDEKTSV4RRFFQ69G5FCC".into();
    cases.push(r);
    let mut r = request();
    r.request_id = "01ARZ3NDEKTSV4RRFFQ69G5FCD".into();
    cases.push(r);
    let mut r = request();
    r.tool_ref = "computer@1:type".into();
    cases.push(r);
    // Different arguments than the ones the guard saw: another hash.
    let mut r = request();
    r.action_hash = hash(USER, TOOL, &json!({ "button": "3" }));
    cases.push(r);
    for r in &cases {
        let err = run(&e, r).await.unwrap_err();
        assert_eq!(err.code(), Code::FailedPrecondition);
        assert_eq!(err.message(), "decision_mismatch");
    }
    assert_eq!(e.desktops.inputs().len(), 0);
    // Refusals do not consume the decision.
    run(&e, &request()).await.unwrap();
}

#[tokio::test]
async fn a_user_hold_refuses_every_blocking_state_and_leaves_the_decision_unused() {
    let e = env();
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    for state in [ControlState::User, ControlState::HandoffPending] {
        if state == ControlState::HandoffPending {
            c.apply(USER, AGENT, Action::ViewerGone, None)
                .await
                .unwrap();
        }
        assert_eq!(c.get(USER, AGENT).await.unwrap().state, state);
        let err = run(&e, &request()).await.unwrap_err();
        assert_eq!(err.code(), Code::FailedPrecondition);
        assert_eq!(err.message(), "control_held_by_user");
    }
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(e.actions.status_of(DECISION), None);
    assert_eq!(
        refusal(&e),
        ["control_held_by_user", "control_held_by_user"]
    );
    // Once the agent has control again the same decision executes.
    c.apply(USER, AGENT, Action::HandBack, None).await.unwrap();
    run(&e, &request()).await.unwrap();
    assert_eq!(e.locks.events().last().unwrap().to, ControlState::Agent);
}

#[tokio::test]
async fn a_pending_request_for_control_does_not_block_the_agent() {
    let e = env();
    e.lifecycle
        .control
        .apply(USER, AGENT, Action::Request, None)
        .await
        .unwrap();
    run(&e, &request()).await.unwrap();
}

#[tokio::test]
async fn the_daemon_refusing_input_fails_the_call_and_consumes_the_decision() {
    let e = env();
    e.desktops.hold_for_user(true);
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("failed"));
    assert_eq!(refusal(&e), ["execution_failed"]);
    e.desktops.hold_for_user(false);
    assert_eq!(
        run(&e, &request()).await.unwrap_err().message(),
        "decision_used"
    );
    assert_eq!(e.desktops.inputs().len(), 0);
}

#[tokio::test]
async fn placement_follows_the_agents_settings() {
    let e = env();
    run(&e, &request()).await.unwrap();
    let shared_vm = e.lifecycle.status(&shared(USER)).await.unwrap();
    assert_eq!(e.desktops.inputs()[0].vm_id, shared_vm.id);

    e.lifecycle
        .update_settings(
            USER,
            AGENT,
            &Change {
                isolated: true,
                shared_enabled: false,
                expected_version: 0,
            },
        )
        .await
        .unwrap();
    let second = "01ARZ3NDEKTSV4RRFFQ69G5FCE";
    e.actions.add_decision(second, decision());
    let mut r = request();
    r.decision_id = second.into();
    run(&e, &r).await.unwrap();
    let iso_vm = e.lifecycle.status(&isolated(USER, AGENT)).await.unwrap();
    assert_ne!(iso_vm.id, shared_vm.id);
    assert_eq!(e.desktops.inputs()[1].vm_id, iso_vm.id);
}

#[tokio::test]
async fn a_sleeping_computer_is_woken_before_the_action() {
    let e = env();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    run(&e, &request()).await.unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn without_an_action_store_nothing_executes() {
    let f = Fixture::new();
    let input = input_of(TOOL, &args()).unwrap();
    let err = f
        .lifecycle
        .execute_action(&request(), &input)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
}
