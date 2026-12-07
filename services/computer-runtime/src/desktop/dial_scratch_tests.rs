//! Tests of the scratch clear of `GrpcDesktopDriver` against the stub daemon of `dial_tests.rs`,
//! reached over the in-memory pipe of `dial_workspace_tests.rs`.

use super::workspace::piped;
use super::*;
use crate::desktop::{ProgramDriver, ScratchAnswer, CLEAR_SCRATCH_DEADLINE_S};

/// The agent the call is for.
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
/// The task whose folder is cleared.
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";

fn requests(stub: &StubDesktop) -> Vec<WorkRequest> {
    stub.work.lock().unwrap().requests.clone()
}

fn refuse(stub: &StubDesktop, code: Code, message: &str) {
    stub.work.lock().unwrap().refusal = Some((code, message.into()));
}

#[tokio::test(start_paused = true)]
async fn a_clear_sends_the_agent_and_task_and_a_refusal_is_its_own_answer() {
    let (driver, stub) = piped(StubDesktop::default());

    let cleared = driver.clear_task_scratch(&vm(), AGENT, TASK).await.unwrap();
    refuse(&stub, Code::FailedPrecondition, "scratch_refused");
    let refused = driver.clear_task_scratch(&vm(), AGENT, TASK).await.unwrap();

    assert_eq!(
        (cleared, refused),
        (ScratchAnswer::Cleared, ScratchAnswer::Refused)
    );
    let sent = WorkRequest::ClearScratch(pb::ClearTaskScratchRequest {
        agent_id: AGENT.into(),
        task_id: TASK.into(),
    });
    assert_eq!(requests(&stub), [sent.clone(), sent]);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_without_the_rpc_or_another_refusal_is_an_error() {
    let (driver, stub) = piped(StubDesktop::default());
    for (code, message) in [
        (Code::Unimplemented, ""),
        (Code::FailedPrecondition, "other"),
        (Code::Internal, "desktop_failed"),
    ] {
        refuse(&stub, code, message);
        let e = driver.clear_task_scratch(&vm(), AGENT, TASK).await;
        assert_eq!(e.unwrap_err().message(), format!("vm-daemon: {code}"));
    }
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_never_answers_is_given_up_at_the_deadline() {
    let (driver, stub) = piped(StubDesktop::default());
    stub.work.lock().unwrap().stall = true;
    let begun = tokio::time::Instant::now();

    let e = driver
        .clear_task_scratch(&vm(), AGENT, TASK)
        .await
        .unwrap_err();

    assert_eq!(e.message(), "vm-daemon: clear scratch deadline exceeded");
    assert_eq!(begun.elapsed().as_secs(), CLEAR_SCRATCH_DEADLINE_S);
}
