//! The execute RPCs of the `Computer` service over a real mTLS gRPC channel.
mod common;

use std::sync::Arc;

use common::actions::{self, refusal, token_keys, Call, DECISION, TOKEN_KID, TOKEN_TTL};
use common::grpc::{serve, serve_actions, status, Env, AGENT2, OTHER_USER};
use common::{shared, Fixture, AGENT, T0, USER};
use computer_runtime::control::Action;
use computer_runtime::desktop::{
    AgentOutput, FAKE_EXEC_RESULT, FAKE_INSTALL_RESULT, FAKE_PROGRAM_LIST_RESULT,
    FAKE_PROGRAM_LOGS_RESULT, FAKE_PROGRAM_RESULT, FAKE_PROGRAM_STOP_RESULT,
    FAKE_SCREENSHOT_RESULT, FAKE_UI_TREE_RESULT,
};
use computer_runtime::execute::{EVENT_EXECUTED, MAX_RESULT_BYTES};
use exec_token::SigningKey;
use guard_proto::computer::v1::{
    ControlLock, ExecuteComputerActionRequest, ExecuteFileActionRequest, GetControlRequest,
};
use serde_json::json;
use token_verify::keys::KeyState;
use tonic::Code;

/// The request agent-worker sends for `call`, with `call`'s token.
fn exec_of(call: &Call) -> ExecuteComputerActionRequest {
    ExecuteComputerActionRequest {
        decision_id: call.decision_id.clone(),
        request_id: call.request_id.clone(),
        task_id: call.task_id.clone(),
        user_id: call.user_id.clone(),
        agent_id: call.agent_id.clone(),
        tool_ref: call.tool_ref.clone(),
        arguments: action_hash::canonicalize(&call.arguments),
        destination: call.destination.clone(),
        credential_handle: call.credential_handle.clone(),
        execution_token: call.token(),
    }
}

fn execute(user: &str, agent: &str) -> ExecuteComputerActionRequest {
    exec_of(&Call {
        user_id: user.into(),
        agent_id: agent.into(),
        ..Call::click()
    })
}

#[tokio::test]
async fn only_the_agent_worker_may_execute_actions() {
    let env = serve().await;
    for caller in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/policy-guard",
    ] {
        let err = env
            .client(caller)
            .execute_computer_action(execute(USER, AGENT))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{caller}");
    }
    // The agent worker passes the caller check (this fixture has no action store configured).
    let err = env
        .client("spiffe://magnet.local/agent-worker")
        .execute_computer_action(execute(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    // ...and may call nothing else.
    let err = env
        .client("spiffe://magnet.local/agent-worker")
        .get_status(status(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
}

/// The decision of `file_call()`, which the action env does not hold.
const FILE_DECISION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FD0";

/// A `files@1:read` of `notes.md` by `agent` of `user` under `FILE_DECISION` and the other ids
/// of `Call::click()`.
fn file_call(user: &str, agent: &str) -> Call {
    Call {
        decision_id: FILE_DECISION.into(),
        user_id: user.into(),
        agent_id: agent.into(),
        tool_ref: "files@1:read".into(),
        destination: "internal:files".into(),
        arguments: json!({ "path": "notes.md" }),
        ..Call::click()
    }
}

/// The file request agent-worker sends for `call`, with `call`'s token.
fn file_of(call: &Call) -> ExecuteFileActionRequest {
    let c = exec_of(call);
    ExecuteFileActionRequest {
        decision_id: c.decision_id,
        request_id: c.request_id,
        task_id: c.task_id,
        user_id: c.user_id,
        agent_id: c.agent_id,
        tool_ref: c.tool_ref,
        arguments: c.arguments,
        destination: c.destination,
        credential_handle: c.credential_handle,
        execution_token: c.execution_token,
    }
}

fn execute_file(user: &str, agent: &str) -> ExecuteFileActionRequest {
    file_of(&file_call(user, agent))
}

#[tokio::test]
async fn only_the_agent_worker_may_execute_file_actions() {
    let env = serve().await;
    for caller in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let err = env
            .client(caller)
            .execute_file_action(execute_file(USER, AGENT))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{caller}");
    }
    // The agent worker passes the caller check (this fixture has no file store configured).
    let mut worker = env.client("spiffe://magnet.local/agent-worker");
    let err = worker
        .execute_file_action(execute_file(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "files_unavailable");
    // Malformed requests are rejected before any lookup; computer tools are not file tools.
    let mut bad = execute_file(USER, AGENT);
    bad.decision_id = "nope".into();
    let err = worker.execute_file_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute_file(USER, AGENT);
    bad.tool_ref = "computer@1:click".into();
    let err = worker.execute_file_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute_file(USER, AGENT);
    bad.arguments = br#"{"path":"a","mode":"w"}"#.to_vec();
    let err = worker.execute_file_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
}

#[tokio::test]
async fn malformed_execute_requests_are_rejected_before_any_lookup() {
    let env = serve().await;
    let mut worker = env.client("spiffe://magnet.local/agent-worker");
    let mut bad = execute(USER, AGENT);
    bad.decision_id = "nope".into();
    let err = worker.execute_computer_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute(USER, AGENT);
    bad.arguments = br#"{ "button": "1" }"#.to_vec();
    let err = worker.execute_computer_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let mut bad = execute(USER, AGENT);
    bad.tool_ref = "computer@1:format_disk".into();
    let err = worker.execute_computer_action(bad).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
}

/// Nothing was woken, claimed or audited in the action env.
fn untouched(env: &Env<actions::Env<Fixture>>) {
    let e = &env.fixture;
    assert_eq!(e.actions.events(), vec![]);
    assert_eq!(e.actions.status_of(DECISION), None);
    assert_eq!(e.actions.status_of(FILE_DECISION), None);
    assert_eq!(e.f.store.rows().len(), 0, "no VM was placed");
    assert_eq!(e.f.driver.calls().len(), 0, "no VM was woken");
    assert_eq!(e.desktops.inputs().len(), 0);
}

/// `(case, request call, token sent with it, refusal code)`: tokens that are missing, not signed
/// by a held key, or minted for another action, destination, credential handle, user, task,
/// request or decision than `base`, and `base`'s token sent with a request naming another
/// destination or credential handle.
fn token_cases(base: &Call) -> Vec<(&'static str, Call, String, &'static str)> {
    let rogue = SigningKey::from_secret_bytes("rogue", &[3u8; 32]).unwrap();
    let forged = SigningKey::from_secret_bytes(TOKEN_KID, &[4u8; 32]).unwrap();
    let minted_for = |change: fn(&mut Call)| {
        let mut other = base.clone();
        change(&mut other);
        other.token()
    };
    let refused = |name, token, code| (name, base.clone(), token, code);
    let requested = |name, change: fn(&mut Call)| {
        let mut other = base.clone();
        change(&mut other);
        (name, other, base.token(), "token_mismatch")
    };
    vec![
        refused("missing", String::new(), "token_missing"),
        refused("garbage", "v4.public.bm9wZQ".into(), "token_invalid"),
        refused("unknown key", base.token_signed_by(&rogue), "token_invalid"),
        refused("forged key", base.token_signed_by(&forged), "token_invalid"),
        refused(
            "other request",
            minted_for(|c| c.request_id = "01ARZ3NDEKTSV4RRFFQ69G5FD1".into()),
            "token_mismatch",
        ),
        refused(
            "other decision",
            minted_for(|c| c.decision_id = "01ARZ3NDEKTSV4RRFFQ69G5FD2".into()),
            "token_mismatch",
        ),
        refused(
            "other task",
            minted_for(|c| c.task_id = "01ARZ3NDEKTSV4RRFFQ69G5FD3".into()),
            "token_mismatch",
        ),
        refused(
            "other user",
            minted_for(|c| c.user_id = OTHER_USER.into()),
            "token_mismatch",
        ),
        refused(
            "other agent",
            minted_for(|c| c.agent_id = AGENT2.into()),
            "token_mismatch",
        ),
        refused(
            "other arguments",
            minted_for(|c| c.arguments = json!({ "path": "other.md", "button": "2" })),
            "token_mismatch",
        ),
        refused(
            "other destination",
            minted_for(|c| c.destination = "internal:other".into()),
            "token_mismatch",
        ),
        refused(
            "other credential handle",
            minted_for(|c| c.credential_handle = "cred-other".into()),
            "token_mismatch",
        ),
        refused(
            "other tool",
            minted_for(|c| c.tool_ref = "computer@1:type".into()),
            "token_mismatch",
        ),
        requested("destination only in the request", |c| {
            c.destination = "internal:other".into();
        }),
        requested("credential handle only in the request", |c| {
            c.credential_handle = "cred-other".into();
        }),
    ]
}

#[tokio::test]
async fn execute_calls_without_a_token_for_exactly_this_request_are_refused_on_arrival() {
    let env = serve_actions(Some(token_keys())).await;
    let mut worker = env.worker();
    for (name, call, token, code) in token_cases(&Call::click()) {
        let mut r = exec_of(&call);
        r.execution_token = token;
        let err = worker.execute_computer_action(r).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, code),
            "computer: {name}"
        );
    }
    for (name, call, token, code) in token_cases(&file_call(USER, AGENT)) {
        let mut r = file_of(&call);
        r.execution_token = token;
        let err = worker.execute_file_action(r).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, code),
            "files: {name}"
        );
    }
    untouched(&env);

    // The genuine calls pass: the click executes, the file read reaches its claim.
    let done = worker
        .execute_computer_action(exec_of(&Call::click()))
        .await
        .unwrap()
        .into_inner();
    assert!(!done.already_executed);
    assert_eq!(env.fixture.desktops.inputs().len(), 1);
    let err = worker
        .execute_file_action(execute_file(USER, AGENT))
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_not_found");
}

/// An action on a paused VM wakes it, and the resume forgets the guest (its daemon channel)
/// before the input is sent.
#[tokio::test]
async fn an_action_on_a_paused_vm_forgets_the_guest_before_its_input() {
    let env = serve_actions(Some(token_keys())).await;
    let e = &env.fixture;
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    // The start and the pause.
    assert_eq!(e.desktops.forgotten().len(), 2);

    env.worker()
        .execute_computer_action(exec_of(&Call::click()))
        .await
        .unwrap();

    assert_eq!(e.f.driver.count("resume"), 1);
    assert_eq!(e.desktops.forgotten().len(), 3);
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn without_keys_both_execute_rpcs_are_unavailable_before_anything_happens() {
    for keys in [None, Some(Arc::new(KeyState::new()))] {
        let env = serve_actions(keys).await;
        let mut worker = env.worker();
        let err = worker
            .execute_computer_action(exec_of(&Call::click()))
            .await
            .unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::Unavailable, "token_keys_unavailable")
        );
        let err = worker
            .execute_file_action(execute_file(USER, AGENT))
            .await
            .unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::Unavailable, "token_keys_unavailable")
        );
        untouched(&env);
    }
}

#[tokio::test]
async fn an_expired_token_is_refused_as_decision_expired_unless_it_replays_an_executed_decision() {
    let env = serve_actions(Some(token_keys())).await;
    let e = &env.fixture;
    let mut worker = env.worker();
    // Minted so long ago that it expired (with the clock-skew leeway) before the call; the
    // decision row itself is fresh.
    let stale = Call {
        iat: T0 - TOKEN_TTL - 10,
        ..Call::click()
    };
    let err = worker
        .execute_computer_action(exec_of(&stale))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "decision_expired")
    );
    assert_eq!(refusal(e), ["decision_expired"]);
    assert_eq!(
        e.actions.status_of(DECISION),
        None,
        "the decision stays unused"
    );
    assert_eq!(e.desktops.inputs().len(), 0);

    worker
        .execute_computer_action(exec_of(&Call::click()))
        .await
        .unwrap();
    let again = worker
        .execute_computer_action(exec_of(&stale))
        .await
        .unwrap()
        .into_inner();
    assert!(again.already_executed);
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(refusal(e), ["decision_expired"]);
    let token = stale.token();
    for ev in e.actions.events() {
        assert!(
            !ev.payload.to_string().contains(&token),
            "token in an event"
        );
    }
    assert!(!String::from_utf8(again.result).unwrap().contains(&token));
}

/// #804 G3: a token minted for one action of a tool is refused for another action of the SAME
/// tool when the arguments are valid for both, so the call reaches the token check. Nothing is
/// woken, claimed or audited. The pairs: `files@1:read` -> `files@1:delete` (a read grant's token
/// used for a delete; the same `{path}` is valid for both) and `computer@1:screenshot` ->
/// `computer@1:ui_tree` (no arguments).
#[tokio::test]
async fn a_token_for_one_action_of_a_tool_is_refused_for_another_action_of_it() {
    let env = serve_actions(Some(token_keys())).await;
    let mut worker = env.worker();

    let read = file_call(USER, AGENT);
    for other in ["files@1:delete"] {
        let mut r = file_of(&Call {
            tool_ref: other.into(),
            ..read.clone()
        });
        r.execution_token = read.token();
        let err = worker.execute_file_action(r).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::FailedPrecondition, "token_mismatch"),
            "{other}"
        );
    }

    let screenshot = Call {
        tool_ref: "computer@1:screenshot".into(),
        arguments: json!({}),
        ..Call::click()
    };
    let mut r = exec_of(&Call {
        tool_ref: "computer@1:ui_tree".into(),
        ..screenshot.clone()
    });
    r.execution_token = screenshot.token();
    let err = worker.execute_computer_action(r).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "token_mismatch")
    );
    untouched(&env);

    // The genuine screenshot still passes: the refusals consumed nothing.
    let done = worker
        .execute_computer_action(exec_of(&screenshot))
        .await
        .unwrap()
        .into_inner();
    assert!(!done.already_executed);
    assert_eq!(env.fixture.desktops.inputs().len(), 1);
}

/// #804 G3: the same read token presented for `files@1:write` with the read's arguments is
/// refused before the token is even weighed: a write needs `content`, which the read's arguments
/// lack. So the escalation to a write stops at the request's shape, with nothing claimed.
#[tokio::test]
async fn a_read_token_cannot_carry_a_write_even_with_the_reads_arguments() {
    let env = serve_actions(Some(token_keys())).await;
    let read = file_call(USER, AGENT);
    let mut r = file_of(&Call {
        tool_ref: "files@1:write".into(),
        ..read.clone()
    });
    r.execution_token = read.token();
    let err = env.worker().execute_file_action(r).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::InvalidArgument, "unsupported_action")
    );
    untouched(&env);
}

#[tokio::test]
async fn the_audited_action_hash_binds_the_destination_and_credential_handle() {
    let env = serve_actions(Some(token_keys())).await;
    let call = Call {
        destination: "internal:other".into(),
        credential_handle: "cred-other".into(),
        ..Call::click()
    };
    env.worker()
        .execute_computer_action(exec_of(&call))
        .await
        .unwrap();
    let events = env.fixture.actions.events();
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0].payload["action_hash"],
        hex::encode(call.hash()),
        "the hash of exactly this request, destination and credential handle included"
    );
}

/// `(tool_ref, arguments, the fake desktop's result, its content type)` of the kinds that return
/// output.
fn output_kinds() -> [(&'static str, serde_json::Value, &'static [u8], &'static str); 8] {
    [
        (
            "computer@1:exec",
            json!({ "command": "ls", "timeout_s": 30 }),
            FAKE_EXEC_RESULT,
            "application/json",
        ),
        (
            "computer@1:install_packages",
            json!({ "packages": ["curl"] }),
            FAKE_INSTALL_RESULT,
            "application/json",
        ),
        (
            "computer@1:ui_tree",
            json!({}),
            FAKE_UI_TREE_RESULT,
            "application/json",
        ),
        (
            "computer@1:screenshot",
            json!({}),
            FAKE_SCREENSHOT_RESULT,
            "image/png",
        ),
        (
            "computer@1:start_program",
            json!({ "name": "web", "command": "python3 -m http.server" }),
            FAKE_PROGRAM_RESULT,
            "application/json",
        ),
        (
            "computer@1:list_programs",
            json!({}),
            FAKE_PROGRAM_LIST_RESULT,
            "application/json",
        ),
        (
            "computer@1:program_logs",
            json!({ "name": "web" }),
            FAKE_PROGRAM_LOGS_RESULT,
            "application/json",
        ),
        (
            "computer@1:stop_program",
            json!({ "name": "web" }),
            FAKE_PROGRAM_STOP_RESULT,
            "application/json",
        ),
    ]
}

#[tokio::test]
async fn a_fresh_execution_returns_the_daemon_output_and_a_replay_only_the_summary() {
    for (tool_ref, arguments, output, content_type) in output_kinds() {
        let env = serve_actions(Some(token_keys())).await;
        let e = &env.fixture;
        let mut worker = env.worker();
        let call = Call {
            tool_ref: tool_ref.into(),
            arguments,
            ..Call::click()
        };
        let fresh = worker
            .execute_computer_action(exec_of(&call))
            .await
            .unwrap()
            .into_inner();
        assert!(!fresh.already_executed, "{tool_ref}");
        assert_eq!(fresh.result, output, "{tool_ref}");
        assert_eq!(fresh.content_type, content_type, "{tool_ref}");

        // The audit event records the size and type, never the contents.
        let events = e.actions.events();
        assert_eq!(events.len(), 2, "{tool_ref}");
        assert_eq!(
            events[0].payload["result_bytes"],
            output.len(),
            "{tool_ref}"
        );
        assert_eq!(
            events[0].payload["content_type"], content_type,
            "{tool_ref}"
        );
        assert!(
            !events[0].payload.to_string().contains("fake"),
            "{tool_ref}: output in the audit event"
        );

        // The replay answers the redacted summary, not the output, and runs nothing.
        let replay = worker
            .execute_computer_action(exec_of(&call))
            .await
            .unwrap()
            .into_inner();
        assert!(replay.already_executed, "{tool_ref}");
        assert_eq!(replay.content_type, "", "{tool_ref}");
        let summary = e.actions.summary_of(DECISION).unwrap();
        assert_eq!(replay.result, summary.as_bytes(), "{tool_ref}");
        assert!(!summary.contains("fake"), "{tool_ref}: output stored");
        assert_eq!(e.desktops.inputs().len(), 1, "{tool_ref}");
        assert_eq!(e.actions.events().len(), 2, "{tool_ref}");
    }
}

#[tokio::test]
async fn a_click_returns_no_output_and_audits_no_size() {
    let env = serve_actions(Some(token_keys())).await;
    let done = env
        .worker()
        .execute_computer_action(exec_of(&Call::click()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((done.result.len(), done.content_type.as_str()), (0, ""));
    let events = env.fixture.actions.events();
    assert_eq!(events[0].payload["result_bytes"], 0);
    assert_eq!(events[0].payload["content_type"], "");
}

#[tokio::test]
async fn an_output_over_the_cap_is_refused_after_it_ran_and_audited_with_its_size() {
    let env = serve_actions(Some(token_keys())).await;
    let e = &env.fixture;
    let size = MAX_RESULT_BYTES + 1;
    e.desktops.set_output(AgentOutput {
        result: vec![0u8; size],
        content_type: "image/png".into(),
        ..Default::default()
    });
    let call = Call {
        tool_ref: "computer@1:screenshot".into(),
        arguments: json!({}),
        ..Call::click()
    };
    let mut worker = env.worker();
    let err = worker
        .execute_computer_action(exec_of(&call))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::ResourceExhausted, "result_too_large")
    );
    let events = e.actions.events();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event_type, EVENT_EXECUTED);
    assert_eq!(events[0].payload["result_bytes"], size);
    let replay = worker
        .execute_computer_action(exec_of(&call))
        .await
        .unwrap()
        .into_inner();
    assert!(replay.already_executed);
    assert_eq!(e.desktops.inputs().len(), 1);
}

/// FINDING: `GetControl` answers `handoff_pending` as is (api.rs `lock_of`), not `user`.
#[tokio::test]
async fn get_control_answers_the_agent_runtime_user_then_handoff_pending_during_a_hold() {
    let env = serve_actions(None).await;
    let c = &env.fixture.lifecycle.control;
    let mut rt = env.client("spiffe://magnet.local/agent-runtime");
    let get = GetControlRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
    };
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
    let lock = rt.get_control(get.clone()).await.unwrap().into_inner().lock;
    assert_eq!(lock, ControlLock::User as i32);
    c.apply(USER, AGENT, Action::ViewerGone, None)
        .await
        .unwrap();
    let lock = rt.get_control(get).await.unwrap().into_inner().lock;
    assert_eq!(lock, ControlLock::HandoffPending as i32);
}
