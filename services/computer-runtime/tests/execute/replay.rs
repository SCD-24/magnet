use super::*;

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
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event_type, EVENT_EXECUTED);
    assert_eq!(events[1].event_type, "tool.outcome");
    assert!(events[1].payload.get("arguments").is_none());
    assert_eq!(events[0].user_id, USER);
    assert_eq!(events[0].payload["decision_id"], DECISION);
    assert!(events[0].payload.get("arguments").is_none());
}

#[tokio::test]
async fn replaying_an_executed_decision_answers_from_the_record_and_executes_nothing() {
    let e = env();
    assert_eq!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Executed(computer_runtime::desktop::AgentOutput::default())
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
    // The replay appends nothing: still the executed event and its tool.outcome.
    assert_eq!(e.actions.events().len(), 2);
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
    // ...and after its action token expired.
    let expired = ActionRequest {
        token_expired: true,
        ..request()
    };
    assert!(matches!(
        run_outcome(&e, &expired).await.unwrap(),
        Outcome::Replayed(_)
    ));
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(refusal(&e).len(), 0);
}

#[tokio::test]
async fn another_users_replay_is_refused_not_answered() {
    let e = env();
    run(&e, &request()).await.unwrap();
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
    e.actions
        .add_decision(USER, DECISION, Decision { superseded: true });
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
            Ok(Outcome::Executed(_)) => ran += 1,
            Ok(Outcome::Replayed(_)) => {}
            Err(s) => assert_eq!(s.message(), "decision_used"),
        }
    }
    assert_eq!(ran, 1);
    assert_eq!(e.desktops.inputs().len(), 1);
}
