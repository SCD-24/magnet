//! The real Policy Guard `ProposeAction` handler (store on Postgres) feeding the real Computer
//! Runtime `ExecuteComputerAction` handler (`computer_service`, fake VM and desktop drivers) over
//! mTLS gRPC: the decision rows the guard writes are the ones the runtime re-checks, and the
//! runtime verifies the guard's action tokens against the guard's own published keys. The
//! guard's supersede and the runtime's claim serialize on one advisory lock per decision.
//! DB-gated on `DATABASE_URL`.
mod chain;
#[path = "../../policy-guard/tests/common/mod.rs"]
mod guard_common;

use std::time::Duration;

use chain::*;
use computer_runtime::clock::Clock;
use computer_runtime::execute::{ActionStore, Claim};
use guard_common::Seed;
use guard_proto::computer::v1::ExecuteFileActionRequest;
use guard_proto::guard::v1::{GrantMode, Outcome};
use tonic::Code;

#[tokio::test]
async fn a_grant_allowed_click_executes_once_and_stores_no_arguments() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    let done = c.execute(&allow, &req).await.unwrap();
    assert_eq!(done.status, "executed");
    assert!(!done.already_executed);
    let inputs = c.desktops.inputs();
    assert_eq!(inputs.len(), 1);
    assert_eq!(
        (inputs[0].kind.as_str(), inputs[0].args.clone()),
        ("click", vec!["1".to_string()])
    );
    assert_eq!(
        (
            &inputs[0].execution_token,
            &inputs[0].tool_ref,
            &inputs[0].arguments
        ),
        (&allow.execution_token, &req.tool_ref, &req.arguments),
        "the desktop gets the guard's token and the arguments it binds"
    );
    c.assert_no_arguments_stored(&allow.execution_token).await;
    c.cleanup().await;
}

#[tokio::test]
async fn executing_again_is_answered_from_the_record_and_runs_nothing() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    c.execute(&allow, &req).await.unwrap();
    let again = c.execute(&allow, &req).await.unwrap();
    assert!(again.already_executed);
    assert_eq!(again.status, "executed");
    assert!(String::from_utf8(again.result)
        .unwrap()
        .contains("computer@1:click"));
    assert_eq!(c.desktops.inputs().len(), 1);
    // The guard hands the same decision back for the same request id.
    assert_eq!(c.allowed(&req).await.decision_id, allow.decision_id);
    c.cleanup().await;
}

#[tokio::test]
async fn a_second_claim_while_in_flight_joins_and_gets_the_first_ones_output() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    // An earlier action boots the VM, so both calls below claim at once.
    let warm = c.click();
    c.execute(&c.allowed(&warm).await, &warm).await.unwrap();
    let req = c.click();
    let allow = c.allowed(&req).await;
    // The winner's input keeps its claim open while the other call claims.
    c.desktops.set_input_delay(Duration::from_millis(400));
    let (a, b) = tokio::join!(c.execute(&allow, &req), c.execute(&allow, &req));
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a, b, "the joiner answers exactly as the run it joined");
    assert!(!a.already_executed);
    assert_eq!(c.desktops.inputs().len(), 2, "the click ran once");
    c.cleanup().await;
}

#[tokio::test]
async fn a_claim_after_a_runtime_restart_is_still_refused_as_decision_used() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    // A run before a restart claimed the decision: its row is started, and this runtime has no
    // run of it to join.
    let now = c.clock.now_secs();
    let claimed = c
        .store
        .claim(&c.runtime_request(&allow, &req), false, now)
        .await
        .unwrap();
    assert!(matches!(claimed, Ok(Claim::Run(_))));
    let refused = c.execute(&allow, &req).await.unwrap_err();
    assert_eq!(refused.code(), Code::FailedPrecondition);
    assert_eq!(refused.message(), "decision_used");
    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;
}

#[tokio::test]
async fn tokens_bind_user_agent_task_request_and_arguments() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    let sibling = c.seed.sibling().await;
    {
        let mut tx = sibling.tx().await;
        register_agent(&mut tx, &sibling).await;
        tx.commit().await.unwrap();
    }
    let stranger = Seed::new(c.seed.pool.clone()).await;
    register(&stranger).await;

    let base = exec_request(&c.seed, &allow, &req);
    let mut tampered = base.clone();
    tampered.arguments = br#"{"button":"2"}"#.to_vec();
    let mut other_agent = base.clone();
    other_agent.agent_id = sibling.agent.clone();
    let mut other_task = base.clone();
    other_task.task_id = sibling.task.clone();
    let mut other_request = base.clone();
    other_request.request_id = guard_common::new_id();
    for (name, forged) in [
        ("tampered arguments", tampered),
        ("other agent", other_agent),
        ("other task", other_task),
        ("other request id", other_request),
    ] {
        let err = c
            .worker()
            .execute_computer_action(forged)
            .await
            .unwrap_err();
        assert_eq!(err.message(), "token_mismatch", "{name}");
    }
    let mut other_user = base.clone();
    other_user.user_id = stranger.user.clone();
    other_user.agent_id = stranger.agent.clone();
    let err = c
        .worker()
        .execute_computer_action(other_user)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "token_mismatch");

    assert_eq!(
        c.desktops.inputs().len(),
        0,
        "nothing ran for a forged call"
    );
    // The genuine call still works: refusals do not consume the decision.
    c.execute(&allow, &req).await.unwrap();
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
    stranger.cleanup().await;
    sibling.cleanup().await;
}

/// #804 G3: a token the real guard minted for one action of a tool does not carry another action
/// of the same tool through the runtime: `computer@1:screenshot` -> `computer@1:ui_tree` (same,
/// empty arguments) and `files@1:read` -> `files@1:delete` (same `{path}`). Both are refused as
/// `token_mismatch` and nothing runs; the genuine call still works afterwards.
#[tokio::test]
async fn a_token_binds_the_action_not_just_the_tool() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    c.guard
        .principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".into(), GrantMode::Allow));

    // Computer: allowed screenshot, presented as ui_tree.
    let mut shot = c.click();
    shot.tool_ref = "computer@1:screenshot".into();
    shot.arguments = b"{}".to_vec();
    let allow = c.allowed(&shot).await;
    let mut as_tree = shot.clone();
    as_tree.tool_ref = "computer@1:ui_tree".into();
    let err = c.execute(&allow, &as_tree).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "token_mismatch");

    // Files: allowed read, presented as delete.
    let mut read = c.click();
    read.tool_ref = "files@1:read".into();
    read.arguments = br#"{"path":"notes.md"}"#.to_vec();
    read.destination = "internal:files".into();
    read.credential_handle = String::new();
    let allow_read = c.allowed(&read).await;
    let mut as_delete = read.clone();
    as_delete.tool_ref = "files@1:delete".into();
    let forged = exec_request(&c.seed, &allow_read, &as_delete);
    let err = c
        .worker()
        .execute_file_action(ExecuteFileActionRequest {
            decision_id: forged.decision_id,
            request_id: forged.request_id,
            task_id: forged.task_id,
            user_id: forged.user_id,
            agent_id: forged.agent_id,
            tool_ref: forged.tool_ref,
            arguments: forged.arguments,
            destination: forged.destination,
            credential_handle: forged.credential_handle,
            execution_token: forged.execution_token,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "token_mismatch");
    assert_eq!(
        c.desktops.inputs().len(),
        0,
        "nothing ran for a forged call"
    );

    // The genuine computer call is not consumed by the refusal.
    c.execute(&allow, &shot).await.unwrap();
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
}

#[tokio::test]
async fn block_and_ask_decisions_are_not_executable() {
    let Some(c) = chain(GrantMode::Approve, 60).await else {
        return;
    };
    let asked = c.click();
    let ask = c.propose(&asked).await;
    assert_eq!(ask.outcome(), Outcome::Ask);
    assert_eq!(ask.execution_token, "", "an ASK carries no action token");
    let err = c.execute(&ask, &asked).await.unwrap_err();
    assert_eq!(err.message(), "token_missing");

    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;

    let Some(c) = chain(GrantMode::Deny, 60).await else {
        return;
    };
    let denied = c.click();
    let block = c.propose(&denied).await;
    assert_eq!(block.outcome(), Outcome::Block);
    assert_eq!(block.execution_token, "", "a BLOCK carries no action token");
    let err = c.execute(&block, &denied).await.unwrap_err();
    assert_eq!(err.message(), "token_missing");
    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;
}

#[tokio::test]
async fn an_allow_older_than_the_ttl_is_expired() {
    let Some(c) = chain(GrantMode::Allow, 2).await else {
        return;
    };
    let req = c.click();
    let allow = c.allowed(&req).await;
    // The token's `exp` is the decision time plus the guard's TTL; the runtime judges it.
    c.clock.advance(10);
    let err = c.execute(&allow, &req).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;
}

#[tokio::test]
async fn an_expired_allow_is_superseded_by_a_fresh_proposal_that_executes_once() {
    let Some(c) = chain(GrantMode::Allow, 2).await else {
        return;
    };
    let req = c.click();
    let first = c.allowed(&req).await;
    c.age_decisions(10.0).await;
    c.clock.advance(10);
    let err = c.execute(&first, &req).await.unwrap_err();
    assert_eq!(err.message(), "decision_expired");
    // Back to the wall clock, so the fresh decision's token is not expired on arrival.
    c.clock.advance(-10);
    let fresh = c.allowed(&req).await;
    assert_ne!(fresh.decision_id, first.decision_id);
    c.execute(&fresh, &req).await.unwrap();
    assert_eq!(c.desktops.inputs().len(), 1);
    // The superseded decision never runs, even under an unexpired token, and the fresh one only
    // replays.
    let err = c.execute(&first, &req).await.unwrap_err();
    assert_eq!(err.message(), "decision_expired");
    assert!(c.execute(&fresh, &req).await.unwrap().already_executed);
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
}

#[tokio::test]
async fn an_approval_granted_after_the_ttl_still_executes_exactly_once() {
    let Some(c) = chain(GrantMode::Approve, 2).await else {
        return;
    };
    let req = c.click();
    let ask = c.propose(&req).await;
    assert_eq!(ask.outcome(), Outcome::Ask);
    // The user approves long after the decision lifetime.
    c.age_decisions(10.0).await;
    c.seed
        .set_approval_status(&req.request_id, "approved")
        .await;
    let allow = c.propose(&req).await;
    assert_eq!(allow.outcome(), Outcome::Allow);
    assert_ne!(allow.decision_id, ask.decision_id);
    let done = c.execute(&allow, &req).await.unwrap();
    assert!(!done.already_executed);
    assert_eq!(c.desktops.inputs().len(), 1);
    // A retry of the whole step under the same request id runs nothing more.
    let again = c.allowed(&req).await;
    assert_eq!(again.decision_id, allow.decision_id);
    assert!(c.execute(&again, &req).await.unwrap().already_executed);
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
}
