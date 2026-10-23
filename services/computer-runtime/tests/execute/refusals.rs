use super::*;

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
async fn a_claimed_decision_still_in_flight_is_used_not_expired_once_it_ages_past_the_ttl() {
    let e = env();
    let (req, ttl) = (request(), 60);
    let now = e.f.clock.now_secs();
    assert_eq!(
        e.actions.claim(&req, false, now, now, ttl).await.unwrap(),
        Ok(Claim::Run)
    );
    e.f.clock.advance(ttl + 1);
    let now = e.f.clock.now_secs();
    assert_eq!(
        e.actions.claim(&req, false, now, now, ttl).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
    let mut forged = req.clone();
    forged.action_hash = [9; 32];
    assert_eq!(
        e.actions
            .claim(&forged, false, now, now, ttl)
            .await
            .unwrap(),
        Err(Reason::DecisionExpired)
    );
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
