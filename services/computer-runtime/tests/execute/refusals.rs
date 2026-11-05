use super::*;
use common::actions::run_tool;
use serde_json::json;

#[tokio::test]
async fn unknown_and_foreign_decisions_are_refused() {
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
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(refusal(&e), ["decision_not_found", "decision_not_found"]);
}

#[tokio::test]
async fn a_claimed_decision_still_in_flight_is_used_not_expired_once_its_token_expired() {
    let e = env();
    let req = request();
    let now = e.f.clock.now_secs();
    assert!(matches!(
        e.actions.claim(&req, false, now).await.unwrap(),
        Ok(Claim::Run(_))
    ));
    let expired = ActionRequest {
        token_expired: true,
        ..req
    };
    assert_eq!(
        e.actions.claim(&expired, false, now).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
}

#[tokio::test]
async fn an_expired_token_is_refused_as_decision_expired_and_audited() {
    let e = env();
    let expired = ActionRequest {
        token_expired: true,
        ..request()
    };
    let err = run(&e, &expired).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(refusal(&e), ["decision_expired"]);
    assert_eq!(
        e.actions.status_of(DECISION),
        None,
        "the decision stays unused"
    );
}

#[tokio::test]
async fn the_decision_age_is_judged_by_the_token_alone() {
    let e = env();
    // Long past the guard's decision lifetime: the token verified on arrival had not expired.
    e.f.clock.advance(600);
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

/// The three program inputs run during a hold, with a desktop that cannot start, and leave the lock
/// and the desktop exactly as they were.
#[tokio::test]
async fn the_control_free_kinds_run_during_a_hold_and_disturb_nothing() {
    let e = env();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    let before = c.get(USER, AGENT).await.unwrap();
    let lock_events = e.locks.events().len();
    e.desktops.fail_on("ensure");
    e.desktops.fail_on("set_control");
    let calls = e.desktops.calls().len();
    for (tool, arguments) in [
        ("computer@1:list_programs", json!({})),
        ("computer@1:program_logs", json!({ "name": "web" })),
        ("computer@1:stop_program", json!({ "name": "web" })),
    ] {
        run_tool(&e, tool, arguments).await.unwrap();
    }
    let inputs = e.desktops.inputs();
    assert_eq!(inputs.len(), 3);
    assert!(inputs.iter().all(|i| i.display == 0), "{inputs:?}");
    let after = c.get(USER, AGENT).await.unwrap();
    assert_eq!((after.state, after.version), (before.state, before.version));
    assert_eq!(e.locks.events().len(), lock_events);
    let ops = e.desktops.calls()[calls..]
        .iter()
        .map(|c| c.op)
        .collect::<Vec<_>>();
    assert_eq!(ops, ["agent_input"; 3], "no desktop start and no lock push");
    assert_eq!(refusal(&e), Vec::<String>::new());
}

#[tokio::test]
async fn every_other_kind_stays_refused_during_a_hold() {
    let e = env();
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    for (tool, arguments) in [
        (
            "computer@1:start_program",
            json!({ "name": "web", "command": "true" }),
        ),
        (
            "computer@1:exec",
            json!({ "command": "true", "timeout_s": 5 }),
        ),
        ("computer@1:install_packages", json!({ "packages": ["jq"] })),
        ("computer@1:screenshot", json!({})),
    ] {
        let err = run_tool(&e, tool, arguments).await.unwrap_err();
        assert_eq!(err.message(), "control_held_by_user", "{tool}");
    }
    assert_eq!(e.desktops.inputs().len(), 0);
}

#[tokio::test]
async fn the_control_free_kinds_start_no_desktop_with_no_hold_either() {
    let e = env();
    e.desktops.fail_on("ensure");
    run_tool(&e, "computer@1:list_programs", json!({}))
        .await
        .unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.f.store.rows().len(), 1);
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
