use super::*;

fn req() -> ActionRequest {
    ActionRequest {
        decision_id: "D".into(),
        request_id: "R".into(),
        task_id: "T".into(),
        user_id: "U".into(),
        agent_id: "A".into(),
        tool_ref: "computer@1:click".into(),
        action_hash: [7; 32],
        token_expired: false,
        execution_token: "v4.public.secret-token".into(),
        arguments: br#"{"button":"1"}"#.to_vec(),
        destination: String::new(),
        credential_handle: String::new(),
    }
}

fn summary() -> Value {
    json!({
        "call_shape": { "program": "computer@1:click", "subcommand": null, "names": ["button"], "segments": 1 },
        "status": "ok",
        "error_class": null,
        "duration_ms": 7,
    })
}

fn decision() -> Decision {
    Decision { superseded: false }
}

fn expired() -> ActionRequest {
    ActionRequest {
        token_expired: true,
        ..req()
    }
}

#[test]
fn a_live_decision_under_a_fresh_token_is_accepted() {
    assert_eq!(check(Some(&decision()), &req()), Ok(()));
}

#[test]
fn a_missing_or_superseded_decision_or_an_expired_token_is_refused() {
    assert_eq!(check(None, &req()), Err(Reason::DecisionNotFound));
    assert_eq!(check(None, &expired()), Err(Reason::DecisionNotFound));
    let superseded = Decision { superseded: true };
    assert_eq!(
        check(Some(&superseded), &req()),
        Err(Reason::DecisionExpired)
    );
    assert_eq!(
        check(Some(&decision()), &expired()),
        Err(Reason::DecisionExpired)
    );
}

#[test]
fn audit_payloads_never_carry_arguments() {
    let p = event_payload(&req(), Some("decision_used"));
    assert!(p.get("arguments").is_none());
    assert_eq!(p["reason"], "decision_used");
}

#[test]
fn the_token_is_never_in_a_payload_a_summary_or_debug_output() {
    let r = req();
    for text in [
        event_payload(&r, Some("decision_used")).to_string(),
        result_summary(&r),
        format!("{r:?}"),
    ] {
        assert!(!text.contains("secret-token"), "token leaked: {text}");
        assert!(!text.contains("button"), "arguments leaked: {text}");
    }
}

fn store() -> MemActions {
    let s = MemActions::new();
    s.add_decision("U", "D", decision());
    s
}

/// Claims `req()` at `at`; the claim id of the run it must start.
async fn claimed(s: &MemActions, at: i64) -> String {
    match s.claim(&req(), false, at).await.unwrap() {
        Ok(Claim::Run(id)) => id,
        other => panic!("expected a run, got {other:?}"),
    }
}

fn reasons(s: &MemActions) -> Vec<String> {
    s.events()
        .iter()
        .filter(|e| e.event_type != EVENT_TOOL_OUTCOME)
        .map(|e| e.payload["reason"].as_str().unwrap_or("-").to_string())
        .collect()
}

#[tokio::test]
async fn a_released_claim_can_be_claimed_again_and_runs_once() {
    let s = store();
    let first = claimed(&s, 110).await;
    s.release(&req(), &first, 110).await.unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_RELEASED));
    assert_eq!(reasons(&s), [REASON_EXECUTION_RETRYABLE]);
    let second = claimed(&s, 111).await;
    assert_ne!(first, second);
    assert_eq!(
        s.claim(&req(), false, 111).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
    s.finish(&req(), &second, true, None, &summary(), 112)
        .await
        .unwrap();
    s.release(&req(), &second, 113).await.unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    assert_eq!(
        reasons(&s),
        [REASON_EXECUTION_RETRYABLE, "decision_used", "-"]
    );
}

#[tokio::test]
async fn a_stale_release_or_finish_cannot_end_a_later_claim() {
    let s = store();
    let first = claimed(&s, 110).await;
    s.release(&req(), &first, 110).await.unwrap();
    let second = claimed(&s, 111).await;
    // The first claim's release and finish, retried after their replies were lost.
    s.release(&req(), &first, 111).await.unwrap();
    s.finish(&req(), &first, true, None, &summary(), 111)
        .await
        .unwrap();
    s.finish(&req(), &first, false, None, &summary(), 111)
        .await
        .unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_STARTED));
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    assert_eq!(reasons(&s), [REASON_EXECUTION_RETRYABLE]);
    s.finish(&req(), &second, true, None, &summary(), 112)
        .await
        .unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    assert_eq!(reasons(&s), [REASON_EXECUTION_RETRYABLE, "-"]);
}

#[tokio::test]
async fn a_released_claim_under_an_expired_token_is_expired_but_a_started_one_is_used() {
    let s = store();
    let first = claimed(&s, 110).await;
    s.release(&req(), &first, 110).await.unwrap();
    assert_eq!(
        s.claim(&expired(), false, 161).await.unwrap(),
        Err(Reason::DecisionExpired)
    );
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_RELEASED));
    assert!(matches!(
        s.claim(&req(), false, 170).await.unwrap(),
        Ok(Claim::Run(_))
    ));
    assert_eq!(
        s.claim(&expired(), false, 171).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
    assert_eq!(
        reasons(&s),
        [
            REASON_EXECUTION_RETRYABLE,
            "decision_expired",
            "decision_used"
        ]
    );
}

#[tokio::test]
async fn a_superseded_decision_is_expired_and_another_users_is_not_found() {
    let s = MemActions::new();
    s.add_decision("U", "D", Decision { superseded: true });
    assert_eq!(
        s.claim(&req(), false, 110).await.unwrap(),
        Err(Reason::DecisionExpired)
    );
    let s = MemActions::new();
    s.add_decision("V", "D", decision());
    assert_eq!(
        s.claim(&req(), false, 110).await.unwrap(),
        Err(Reason::DecisionNotFound)
    );
    assert_eq!(s.status_of("D"), None);
    assert_eq!(reasons(&s), ["decision_not_found"]);
}

#[tokio::test]
async fn an_expired_token_is_refused_and_audited_unless_the_decision_was_executed() {
    let expired = expired();
    let s = store();
    assert_eq!(
        s.claim(&expired, false, 110).await.unwrap(),
        Err(Reason::DecisionExpired)
    );
    assert_eq!(s.status_of("D"), None);
    assert_eq!(reasons(&s), ["decision_expired"]);

    let s = store();
    let id = claimed(&s, 110).await;
    s.finish(&req(), &id, true, None, &summary(), 111)
        .await
        .unwrap();
    let summary = result_summary(&req());
    assert_eq!(s.executed(&expired).await.unwrap(), Some(summary.clone()));
    assert_eq!(
        s.claim(&expired, false, 112).await.unwrap(),
        Ok(Claim::Executed(summary))
    );
    assert_eq!(reasons(&s), ["-"]);
}

#[tokio::test]
async fn only_an_executed_row_is_answered_by_executed() {
    let s = store();
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    let id = claimed(&s, 110).await;
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    s.release(&req(), &id, 110).await.unwrap();
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    let id = claimed(&s, 111).await;
    s.finish(&req(), &id, false, None, &summary(), 112)
        .await
        .unwrap();
    assert_eq!(s.executed(&req()).await.unwrap(), None);

    let s = store();
    let id = claimed(&s, 110).await;
    s.finish(&req(), &id, true, None, &summary(), 111)
        .await
        .unwrap();
    assert_eq!(
        s.executed(&req()).await.unwrap(),
        Some(result_summary(&req()))
    );
}

#[tokio::test]
async fn finish_is_retried_and_an_unrecorded_end_is_an_error() {
    let s = store();
    let id = claimed(&s, 110).await;
    s.fail_finish(FINISH_ATTEMPTS - 1);
    finish_durably(&s, &req(), &id, true, None, &summary(), 111)
        .await
        .unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    let types: Vec<_> = s.events().iter().map(|e| e.event_type).collect();
    assert_eq!(types, [EVENT_EXECUTED, EVENT_TOOL_OUTCOME]);
    let outcome = &s.events()[1].payload;
    assert_eq!(outcome["taskId"], "T");
    assert_eq!(outcome["toolRef"], "computer@1:click");
    assert_eq!(outcome["action"], "click");
    assert_eq!(outcome["callShape"]["names"], json!(["button"]));
    assert_eq!(outcome["status"], "ok");
    assert_eq!(outcome["errorClass"], "ok");
    assert_eq!(outcome["durationMs"], 7);
    assert!(!outcome.to_string().contains("\"1\""));

    let s = store();
    let id = claimed(&s, 110).await;
    s.fail_finish(FINISH_ATTEMPTS);
    let err = finish_durably(&s, &req(), &id, true, None, &summary(), 111)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(err.message(), "audit_not_recorded");
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_STARTED));
    assert_eq!(s.events().len(), 0);
}

#[tokio::test]
async fn finish_on_an_ended_row_changes_and_appends_nothing() {
    let s = store();
    let id = claimed(&s, 110).await;
    s.finish(&req(), &id, true, None, &summary(), 111)
        .await
        .unwrap();
    s.finish(&req(), &id, false, None, &summary(), 112)
        .await
        .unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    assert_eq!(s.events().len(), 2);
}

#[tokio::test]
async fn a_failed_execution_appends_a_refusal_and_no_tool_outcome() {
    let s = store();
    let id = claimed(&s, 110).await;
    s.finish(&req(), &id, false, None, &summary(), 111)
        .await
        .unwrap();
    let types: Vec<_> = s.events().iter().map(|e| e.event_type).collect();
    assert_eq!(types, [EVENT_REFUSED]);
}

#[tokio::test]
async fn release_is_retried() {
    let s = store();
    let id = claimed(&s, 110).await;
    s.fail_release(1);
    release_claim(&s, &req(), &id, 111).await;
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_RELEASED));
    assert_eq!(reasons(&s), [REASON_EXECUTION_RETRYABLE]);

    let s = store();
    let id = claimed(&s, 110).await;
    s.fail_release(FINISH_ATTEMPTS);
    release_claim(&s, &req(), &id, 111).await;
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_STARTED));
    assert_eq!(s.events().len(), 0);
}
