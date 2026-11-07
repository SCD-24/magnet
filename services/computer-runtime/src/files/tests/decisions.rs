use super::*;

#[tokio::test]
async fn the_same_decision_executed_again_is_a_replay_with_no_second_write() {
    let e = env();
    let args = json!({"path": "a.txt", "content": "once"});
    let req = e.request("write", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    assert!(matches!(
        e.svc.execute(&req, &action).await.unwrap(),
        FileOutcome::Result(_)
    ));
    let again = e.svc.execute(&req, &action).await.unwrap();
    match again {
        FileOutcome::Replayed(summary) => {
            assert!(summary.contains(&req.decision_id));
            assert!(!summary.contains("once"));
        }
        FileOutcome::Result(v) => panic!("ran twice: {v}"),
    }
    assert_eq!(e.files.files_of(USER)[0].version, 1);
    assert_eq!(e.files.events().len(), 1);
    assert_eq!(e.objects.len(), 1);
    let kinds: Vec<_> = e.actions.events().iter().map(|ev| ev.event_type).collect();
    assert_eq!(kinds, [EVENT_EXECUTED, EVENT_TOOL_OUTCOME]);
}

#[tokio::test]
async fn a_user_hold_refuses_and_leaves_the_decision_unused() {
    let e = env();
    e.control
        .apply(USER, AGENT, ControlAction::TakeOver, None)
        .await
        .unwrap();
    let args = json!({"path": "a.txt", "content": "x"});
    let req = e.request("write", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert_eq!(e.files.events().len(), 0);
    assert!(e.objects.is_empty());
    assert_eq!(e.actions.status_of(&req.decision_id), None);
    let events = e.actions.events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event_type, EVENT_REFUSED);
    assert_eq!(events[0].payload["reason"], "control_held_by_user");
}

#[tokio::test]
async fn a_pending_request_for_control_does_not_block_file_actions() {
    let e = env();
    e.control
        .apply(USER, AGENT, ControlAction::Request, None)
        .await
        .unwrap();
    let wrote = e
        .call("write", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert_eq!(wrote["version"], 1);
}

#[tokio::test]
async fn a_refused_decision_executes_nothing_and_is_audited() {
    let e = env();
    let args = json!({"path": "a.txt", "content": "x"});
    let mut req = e.request("write", &args);
    req.decision_id = "UNKNOWN".into();
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_not_found");
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert_eq!(e.actions.events()[0].event_type, EVENT_REFUSED);
    // A token that had expired when the call arrived does not authorize this write.
    let mut req = e.request("write", &args);
    req.token_expired = true;
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert_eq!(e.actions.status_of(&req.decision_id), None);
    let reasons: Vec<_> = e
        .actions
        .events()
        .iter()
        .map(|ev| ev.payload["reason"].clone())
        .collect();
    assert_eq!(reasons, ["decision_not_found", "decision_expired"]);
}

#[tokio::test]
async fn without_an_object_store_the_call_is_unavailable_and_claims_nothing() {
    let actions = Arc::new(MemActions::new());
    let svc = FileActions::new(
        actions.clone(),
        Arc::new(MemFiles::new()),
        None,
        control(),
        Arc::new(FakeClock::new(T0)),
        Arc::new(MemSettings::default()),
        FileLimits {
            agent_quota: 1,
            user_quota: 1,
        },
    );
    let req = ActionRequest {
        decision_id: "D".into(),
        request_id: "R".into(),
        task_id: TASK.into(),
        user_id: USER.into(),
        agent_id: AGENT.into(),
        tool_ref: "files@1:list".into(),
        action_hash: [0; 32],
        token_expired: false,
        execution_token: String::new(),
        arguments: br#"{"prefix":""}"#.to_vec(),
        destination: "internal:files".into(),
        credential_handle: String::new(),
    };
    let action = Action::List {
        prefix: String::new(),
        cursor: None,
    };
    let err = svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(err.message(), "files_unavailable");
    assert_eq!(actions.events().len(), 0);
    assert_eq!(actions.status_of("D"), None);
}

/// The single action audit reason recorded so far, with its event type.
fn only_event(e: &Env) -> (&'static str, Value) {
    let events = e.actions.events();
    assert_eq!(events.len(), 1);
    (events[0].event_type, events[0].payload["reason"].clone())
}

#[tokio::test]
async fn a_backend_failure_of_a_read_releases_the_decision_and_the_same_request_retries() {
    let e = env();
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "shared/a", 2);
    e.objects.insert("shared/a", b"hi", "text/plain");
    e.objects.fail_get(1);
    let args = json!({"path": "a.txt"});
    let req = e.request("read", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("released")
    );
    assert_eq!(
        only_event(&e),
        (EVENT_REFUSED, json!("execution_retryable"))
    );
    match e.svc.execute(&req, &action).await.unwrap() {
        FileOutcome::Result(v) => assert_eq!(v["text"], "hi"),
        FileOutcome::Replayed(s) => panic!("unexpected replay {s}"),
    }
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("executed")
    );
    assert_eq!(e.actions.events()[1].event_type, EVENT_EXECUTED);
}

#[tokio::test]
async fn a_failure_to_store_the_object_releases_the_decision_and_the_same_request_retries() {
    let e = env();
    e.objects.fail_put(1);
    let args = json!({"path": "a.txt", "content": "x"});
    let req = e.request("write", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("released")
    );
    assert_eq!(e.files.files_of(USER).len(), 0);
    match e.svc.execute(&req, &action).await.unwrap() {
        FileOutcome::Result(v) => assert_eq!(v["version"], 1),
        FileOutcome::Replayed(s) => panic!("unexpected replay {s}"),
    }
}

#[tokio::test]
async fn a_failure_of_the_write_transaction_consumes_the_decision_and_never_writes_twice() {
    let e = env();
    // The write lands but its commit reply is lost.
    e.files.fail_after_commit(1);
    let args = json!({"path": "a.txt", "content": "x"});
    let req = e.request("write", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("failed")
    );
    assert_eq!(only_event(&e), (EVENT_REFUSED, json!("execution_failed")));
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.message(), "decision_used");
    let files = e.files.files_of(USER);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].version, 1);
    assert_eq!(e.files.events().len(), 1);
    // The row that landed still finds its object.
    assert_eq!(
        e.objects.bytes(&files[0].object_key).as_deref(),
        Some(&b"x"[..])
    );
}

#[tokio::test]
async fn a_failure_of_the_remove_transaction_consumes_the_decision() {
    let e = env();
    e.call("write", json!({"path": "a.txt", "content": "x"}))
        .await;
    e.files.fail_after_commit(1);
    let args = json!({"path": "a.txt"});
    let req = e.request("delete", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("failed")
    );
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.message(), "decision_used");
}

#[tokio::test]
async fn a_missing_object_consumes_the_decision() {
    let e = env();
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "shared/gone", 2);
    let args = json!({"path": "a.txt"});
    let req = e.request("read", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.message(), "object_missing");
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("failed")
    );
    assert_eq!(only_event(&e), (EVENT_REFUSED, json!("execution_failed")));
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.message(), "decision_used");
}

#[tokio::test]
async fn a_failed_release_still_answers_the_backend_failure() {
    let e = env();
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "shared/a", 2);
    e.objects.insert("shared/a", b"hi", "text/plain");
    e.objects.fail_get(1);
    e.actions.fail_release(usize::MAX);
    let args = json!({"path": "a.txt"});
    let req = e.request("read", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("started")
    );
}

#[tokio::test]
async fn an_audit_that_cannot_be_recorded_fails_the_call() {
    let e = env();
    e.actions.fail_finish(1);
    let wrote = e
        .call("write", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert_eq!(wrote["version"], 1);
    let kinds: Vec<_> = e.actions.events().iter().map(|ev| ev.event_type).collect();
    assert_eq!(kinds, [EVENT_EXECUTED, EVENT_TOOL_OUTCOME]);

    e.actions.fail_finish(usize::MAX);
    let args = json!({"path": "b.txt", "content": "y"});
    let req = e.request("write", &args);
    let action = action_of(&req.tool_ref, &args).unwrap();
    let err = e.svc.execute(&req, &action).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(err.message(), "audit_not_recorded");
    assert_eq!(
        e.actions.status_of(&req.decision_id).as_deref(),
        Some("started")
    );
}

#[tokio::test]
async fn audit_events_are_untrusted_agent_events_without_content() {
    let e = env();
    e.call("write", json!({"path": "a.txt", "content": "TOP SECRET"}))
        .await;
    e.call("write", json!({"path": "a.txt", "content": "TOP SECRET 2"}))
        .await;
    e.call("delete", json!({"path": "a.txt"})).await;
    let events = e.files.events();
    let kinds: Vec<_> = events.iter().map(|ev| ev.event_type).collect();
    assert_eq!(kinds, [EVENT_CREATED, EVENT_UPDATED, EVENT_DELETED]);
    for ev in &events {
        assert_eq!(ev.trust, "untrusted");
        assert_eq!(ev.source, format!("agent:{AGENT}"));
        assert_eq!(ev.user_id, USER);
        let keys: Vec<&str> = ev
            .payload
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, ["path", "sha256", "size_bytes", "version"]);
        assert!(!ev.payload.to_string().contains("SECRET"));
    }
    // The decision audit events carry identifiers only.
    for ev in e.actions.events() {
        assert!(!ev.payload.to_string().contains("SECRET"));
    }
}
