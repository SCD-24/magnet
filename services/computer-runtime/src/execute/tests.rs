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
    }
}

fn decision() -> Decision {
    Decision {
        user_id: "U".into(),
        agent_id: "A".into(),
        task_id: "T".into(),
        request_id: Some("R".into()),
        tool_ref: Some("computer@1:click".into()),
        action_hash: vec![7; 32],
        allowed: true,
        superseded: false,
        decided_at: 100,
    }
}

#[test]
fn a_matching_fresh_allow_decision_is_accepted() {
    assert_eq!(check(Some(&decision()), &req(), 110, 60), Ok(()));
    assert_eq!(check(Some(&decision()), &req(), 160, 60), Ok(()));
}

#[test]
fn every_defect_has_its_own_reason() {
    let r = req();
    assert_eq!(check(None, &r, 110, 60), Err(Reason::DecisionNotFound));
    let mut d = decision();
    d.allowed = false;
    assert_eq!(
        check(Some(&d), &r, 110, 60),
        Err(Reason::DecisionNotAllowed)
    );
    assert_eq!(
        check(Some(&decision()), &r, 161, 60),
        Err(Reason::DecisionExpired)
    );
    let mut d = decision();
    d.superseded = true;
    assert_eq!(check(Some(&d), &r, 110, 60), Err(Reason::DecisionExpired));
    let mutations: [fn(&mut Decision); 6] = [
        |d| d.agent_id = "X".into(),
        |d| d.task_id = "X".into(),
        |d| d.request_id = Some("X".into()),
        |d| d.request_id = None,
        |d| d.tool_ref = Some("computer@1:type".into()),
        |d| d.action_hash = vec![8; 32],
    ];
    for m in mutations {
        let mut d = decision();
        m(&mut d);
        assert_eq!(check(Some(&d), &r, 110, 60), Err(Reason::DecisionMismatch));
    }
    let mut d = decision();
    d.user_id = "V".into();
    assert_eq!(check(Some(&d), &r, 110, 60), Err(Reason::DecisionNotFound));
}

#[test]
fn tools_map_to_desktop_inputs() {
    let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    assert_eq!(
        input_of("computer@1:move", &v(r#"{"x":10,"y":20}"#)),
        Some(Input {
            kind: "move",
            args: vec!["10".into(), "20".into()]
        })
    );
    assert_eq!(
        input_of("computer@1:click", &v(r#"{"button":"1"}"#)).map(|i| i.kind),
        Some("click")
    );
    assert_eq!(
        input_of("computer@1:type", &v(r#"{"text":"hi"}"#)).map(|i| i.args),
        Some(vec!["hi".to_string()])
    );
    assert_eq!(
        input_of("computer@1:key", &v(r#"{"combo":"ctrl+l"}"#))
            .unwrap()
            .kind,
        "key"
    );
    assert_eq!(
        input_of("computer@1:scroll", &v(r#"{"direction":"up"}"#))
            .unwrap()
            .kind,
        "scroll"
    );
}

#[test]
fn unsupported_or_malformed_inputs_map_to_nothing() {
    let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    assert_eq!(input_of("computer@1:format", &v("{}")), None);
    assert_eq!(input_of("computer@2:click", &v(r#"{"button":"1"}"#)), None);
    assert_eq!(input_of("shell@1:click", &v(r#"{"button":"1"}"#)), None);
    assert_eq!(input_of("computer@1:click", &v("{}")), None);
    assert_eq!(
        input_of("computer@1:click", &v(r#"{"button":"1","extra":1}"#)),
        None
    );
    assert_eq!(input_of("computer@1:click", &v(r#"{"button":1.5}"#)), None);
    assert_eq!(input_of("computer@1:click", &v("[1]")), None);
}

#[test]
fn audit_payloads_never_carry_arguments() {
    let p = event_payload(&req(), Some("decision_used"));
    assert!(p.get("arguments").is_none());
    assert_eq!(p["reason"], "decision_used");
}

fn store() -> MemActions {
    let s = MemActions::new();
    s.add_decision("D", decision());
    s
}

fn reasons(s: &MemActions) -> Vec<String> {
    s.events()
        .iter()
        .map(|e| e.payload["reason"].as_str().unwrap_or("-").to_string())
        .collect()
}

#[tokio::test]
async fn a_released_claim_can_be_claimed_again_and_runs_once() {
    let s = store();
    assert_eq!(
        s.claim(&req(), false, 110, 110, 60).await.unwrap(),
        Ok(Claim::Run)
    );
    s.release(&req(), 110).await.unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_RELEASED));
    assert_eq!(reasons(&s), [REASON_EXECUTION_RETRYABLE]);
    assert_eq!(
        s.claim(&req(), false, 111, 111, 60).await.unwrap(),
        Ok(Claim::Run)
    );
    assert_eq!(
        s.claim(&req(), false, 111, 111, 60).await.unwrap(),
        Err(Reason::DecisionUsed)
    );
    s.finish(&req(), true, 112).await.unwrap();
    s.release(&req(), 113).await.unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    assert_eq!(
        reasons(&s),
        [REASON_EXECUTION_RETRYABLE, "decision_used", "-"]
    );
}

#[tokio::test]
async fn a_released_claim_past_the_ttl_is_expired_but_a_started_one_is_used() {
    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.release(&req(), 110).await.unwrap();
    assert_eq!(
        s.claim(&req(), false, 161, 161, 60).await.unwrap(),
        Err(Reason::DecisionExpired)
    );
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_RELEASED));
    assert_eq!(
        s.claim(&req(), false, 160, 170, 60).await.unwrap(),
        Ok(Claim::Run)
    );
    assert_eq!(
        s.claim(&req(), false, 161, 161, 60).await.unwrap(),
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
async fn only_an_executed_row_is_answered_by_executed() {
    let s = store();
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    s.release(&req(), 110).await.unwrap();
    assert_eq!(s.executed(&req()).await.unwrap(), None);
    s.claim(&req(), false, 111, 111, 60).await.unwrap().unwrap();
    s.finish(&req(), false, 112).await.unwrap();
    assert_eq!(s.executed(&req()).await.unwrap(), None);

    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.finish(&req(), true, 111).await.unwrap();
    assert_eq!(
        s.executed(&req()).await.unwrap(),
        Some(result_summary(&req()))
    );
}

#[tokio::test]
async fn finish_is_retried_and_an_unrecorded_end_is_an_error() {
    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.fail_finish(FINISH_ATTEMPTS - 1);
    finish_durably(&s, &req(), true, 111).await.unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    assert_eq!(s.events().len(), 1);

    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.fail_finish(FINISH_ATTEMPTS);
    let err = finish_durably(&s, &req(), true, 111).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(err.message(), "audit_not_recorded");
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_STARTED));
    assert_eq!(s.events().len(), 0);
}

#[tokio::test]
async fn finish_on_an_ended_row_changes_and_appends_nothing() {
    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.finish(&req(), true, 111).await.unwrap();
    s.finish(&req(), false, 112).await.unwrap();
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_EXECUTED));
    assert_eq!(s.events().len(), 1);
}

#[tokio::test]
async fn release_is_retried() {
    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.fail_release(1);
    release_claim(&s, &req(), 111).await;
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_RELEASED));
    assert_eq!(reasons(&s), [REASON_EXECUTION_RETRYABLE]);

    let s = store();
    s.claim(&req(), false, 110, 110, 60).await.unwrap().unwrap();
    s.fail_release(FINISH_ATTEMPTS);
    release_claim(&s, &req(), 111).await;
    assert_eq!(s.status_of("D").as_deref(), Some(STATUS_STARTED));
    assert_eq!(s.events().len(), 0);
}
