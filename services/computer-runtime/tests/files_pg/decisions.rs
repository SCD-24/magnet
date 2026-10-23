use super::*;

#[tokio::test]
async fn another_users_decision_is_not_found() {
    let Some(e) = env().await else { return };
    let (user_a, agents_a) = seed(&e.admin, 1).await;
    let (user_b, agents_b) = seed(&e.admin, 1).await;
    let svc = e.actions(1_000_000, 1_000_000);
    let args = json!({ "path": "notes.md", "content": "secret" });
    let tool = "files@1:write";

    // B's decision, presented as A's: row-level security hides it from A's claim.
    let theirs = e.decision(&user_b, &agents_b[0], tool, &args).await;
    let forged = ActionRequest {
        user_id: user_a.clone(),
        agent_id: agents_a[0].clone(),
        ..theirs
    };
    let err = svc
        .execute(&forged, &action_of(tool, &args).unwrap())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_not_found");
    assert_eq!(e.used(&user_a).await, 0);
    assert_eq!(e.used(&user_b).await, 0);
    assert_eq!(e.objects.len(), 0, "nothing was uploaded");
}

#[tokio::test]
async fn a_user_hold_refuses_file_actions_and_writes_nothing() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = &agents[0];
    let svc = e.actions(1_000_000, 1_000_000);
    e.control
        .apply(&user, agent, Action::TakeOver, None)
        .await
        .unwrap();
    let args = json!({ "path": "a.md", "content": "x" });
    let err = e
        .run(&svc, &user, agent, "files@1:write", &args)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(e.used(&user).await, 0);
    assert_eq!(e.objects.len(), 0, "nothing was uploaded");
    let refused: Vec<(String, Value)> = read_events(
        &e.admin,
        &user,
        "SELECT type, payload FROM event_log.event WHERE agent_id = $1::text \
         AND type IN ('computer.action_executed', 'computer.action_refused')",
        agent,
    )
    .await;
    assert_eq!(refused.len(), 1);
    assert_eq!(refused[0].0, "computer.action_refused");
    assert_eq!(refused[0].1["reason"], "control_held_by_user");
}

#[tokio::test]
async fn an_expired_token_refuses_file_actions_and_is_audited() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = &agents[0];
    let svc = e.actions(1_000_000, 1_000_000);
    let args = json!({ "path": "a.md", "content": "x" });
    let tool = "files@1:write";
    let expired = ActionRequest {
        token_expired: true,
        ..e.decision(&user, agent, tool, &args).await
    };
    let err = svc
        .execute(&expired, &action_of(tool, &args).unwrap())
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(e.used(&user).await, 0);
    assert_eq!(e.objects.len(), 0, "nothing was uploaded");
    let refused: Vec<(String, Value)> = read_events(
        &e.admin,
        &user,
        "SELECT type, payload FROM event_log.event WHERE agent_id = $1::text \
         AND type IN ('computer.action_executed', 'computer.action_refused')",
        agent,
    )
    .await;
    assert_eq!(refused.len(), 1);
    assert_eq!(refused[0].1["reason"], "decision_expired");
}
