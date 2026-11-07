use super::*;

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
async fn a_failing_input_send_consumes_the_decision_even_when_unavailable() {
    let e = env();
    e.desktops.fail_on("agent_input");
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("failed"));
    assert_eq!(refusal(&e), ["execution_failed"]);
    e.desktops.succeed_on("agent_input");
    assert_eq!(
        run(&e, &request()).await.unwrap_err().message(),
        "decision_used"
    );
}

#[tokio::test]
async fn an_unavailable_desktop_releases_the_decision_and_the_same_request_retries() {
    let e = env();
    e.desktops.fail_on("ensure");
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "driver_failed");
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("released"));
    assert_eq!(refusal(&e), ["execution_retryable"]);
    assert_eq!(e.desktops.inputs().len(), 0);
    e.desktops.succeed_on("ensure");
    assert_eq!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Executed(computer_runtime::desktop::AgentOutput::default())
    );
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("executed"));
}

#[tokio::test]
async fn a_store_failure_while_preparing_releases_the_decision_and_the_same_request_retries() {
    let e = env();
    e.f.store.fail_writes(Write::Touch, WriteFault::Lost, 1);
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.code(), Code::Internal);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("released"));
    assert_eq!(refusal(&e), ["execution_retryable"]);
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Executed(computer_runtime::desktop::AgentOutput::default())
    );
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("executed"));
}

#[tokio::test]
async fn a_failed_release_still_answers_the_original_failure() {
    let e = env();
    e.desktops.fail_on("ensure");
    e.actions.fail_release(usize::MAX);
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.message(), "driver_failed");
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("started"));
    assert_eq!(e.actions.events().len(), 0);
}

#[tokio::test]
async fn finish_is_retried_and_an_unrecorded_audit_fails_the_call() {
    let e = env();
    e.actions.fail_finish(1);
    assert_eq!(
        run_outcome(&e, &request()).await.unwrap(),
        Outcome::Executed(computer_runtime::desktop::AgentOutput::default())
    );
    let kinds: Vec<_> = e.actions.events().iter().map(|ev| ev.event_type).collect();
    assert_eq!(kinds, [EVENT_EXECUTED, "tool.outcome"]);

    let e = env();
    e.actions.fail_finish(usize::MAX);
    let err = run(&e, &request()).await.unwrap_err();
    assert_eq!(err.code(), Code::Internal);
    assert_eq!(err.message(), "audit_not_recorded");
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(e.actions.status_of(DECISION).as_deref(), Some("started"));
}
