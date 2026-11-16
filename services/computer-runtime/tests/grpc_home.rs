//! `files@1` calls on `~/` paths over a real mTLS gRPC channel: they run on the agent's VM
//! (the fake desktop daemon here) and never reach object storage, while every other files call
//! still does.
mod common;

use common::actions::{self, Call};
use common::grpc::{serve, serve_actions, Env};
use common::{Fixture, USER};
use computer_runtime::desktop::AgentOutput;
use guard_proto::computer::v1::{ExecuteComputerActionRequest, ExecuteFileActionRequest};
use serde_json::{json, Value};
use tonic::Code;

/// A `~/` read result as the VM daemon answers it.
const HOME_READ_RESULT: &[u8] =
    br#"{"content":"export const a = 1;\n","sha256":"ab","offset":0,"next_offset":null,"total_chars":20}"#;

/// A files call of `tool` with `arguments` under a fresh decision, stored in `env` when given.
fn file_call(env: Option<&Env<actions::Env<Fixture>>>, tool: &str, arguments: Value) -> Call {
    let decision_id = ulid::Ulid::generate().to_string();
    if let Some(env) = env {
        let decision = actions::decision();
        env.fixture
            .actions
            .add_decision(USER, &decision_id, decision);
    }
    Call {
        decision_id,
        tool_ref: format!("files@1:{tool}"),
        destination: "internal:files".into(),
        arguments,
        ..Call::click()
    }
}

/// The file request agent-worker sends for `call`, with `call`'s token.
fn file_of(call: &Call) -> ExecuteFileActionRequest {
    ExecuteFileActionRequest {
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

/// Runs a files call of `tool` with `arguments` under a fresh decision; its JSON result.
async fn run_file(env: &Env<actions::Env<Fixture>>, tool: &str, arguments: Value) -> Value {
    let call = file_call(Some(env), tool, arguments);
    let done = env.worker().execute_file_action(file_of(&call)).await;
    serde_json::from_slice(&done.unwrap().into_inner().result).unwrap()
}

/// The `(kind, args)` of every input the fake desktop daemon carried out.
fn inputs(env: &Env<actions::Env<Fixture>>) -> Vec<(String, Vec<String>)> {
    let inputs = env.fixture.desktops.inputs().into_iter();
    inputs.map(|i| (i.kind, i.args)).collect()
}

#[tokio::test]
async fn a_home_read_returns_the_daemon_output_unchanged() {
    let env = serve_actions(Some(actions::token_keys())).await;
    env.fixture.desktops.set_output(AgentOutput {
        result: HOME_READ_RESULT.to_vec(),
        content_type: "application/json".into(),
        ..Default::default()
    });
    let call = file_call(
        Some(&env),
        "read",
        json!({ "path": "~/repos/app/src/a.ts" }),
    );
    let done = env.worker().execute_file_action(file_of(&call)).await;
    let done = done.unwrap().into_inner();
    assert_eq!(done.result, HOME_READ_RESULT);
    assert!(!done.already_executed);
    let read = vec![
        "repos/app/src/a.ts".to_string(),
        String::new(),
        String::new(),
    ];
    assert_eq!(inputs(&env), [("home_read".to_string(), read)]);
}

#[tokio::test]
async fn a_home_write_reaches_the_daemon_with_the_arguments_in_order() {
    let env = serve_actions(Some(actions::token_keys())).await;
    let sha = "a".repeat(64);
    let args = json!({ "path": "~/notes.txt", "content": "hi", "expected_sha256": sha });
    run_file_raw(&env, "write", args).await;
    let created = json!({ "path": "~/new.txt", "content": "x", "expected_version": 0 });
    run_file_raw(&env, "write", created).await;
    let strings = |a: [&str; 4]| a.map(str::to_string).to_vec();
    assert_eq!(
        inputs(&env),
        [
            ("home_write".into(), strings(["notes.txt", "hi", &sha, ""])),
            ("home_write".into(), strings(["new.txt", "x", "", "1"])),
        ]
    );
}

/// Runs a files call whose result need not be JSON (the fake daemon answers home writes empty).
async fn run_file_raw(env: &Env<actions::Env<Fixture>>, tool: &str, arguments: Value) {
    let call = file_call(Some(env), tool, arguments);
    env.worker()
        .execute_file_action(file_of(&call))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_home_path_that_makes_no_valid_home_call_is_refused_and_never_stored() {
    let env = serve_actions(Some(actions::token_keys())).await;
    let view = json!({ "path": "~/a.png", "version": 1, "sha256": "ab" });
    assert_eq!(
        run_file(&env, "view", view).await,
        json!({ "error": "attachment_refused" })
    );
    // `expected_version` other than 0 is no home write, and `~/` is never an object key.
    let write = json!({ "path": "~/a.md", "content": "x", "expected_version": 3 });
    assert_eq!(
        run_file(&env, "write", write).await,
        json!({ "error": "invalid_home_call" })
    );
    assert_eq!(
        run_file(&env, "list", json!({ "prefix": "~" })).await,
        json!({ "error": "invalid_home_call" })
    );
    assert_eq!(inputs(&env), []);
    assert_eq!(env.fixture.f.store.rows().len(), 0, "no VM was placed");
}

#[tokio::test]
async fn a_files_ref_is_never_a_computer_action() {
    let env = serve_actions(Some(actions::token_keys())).await;
    let call = file_call(Some(&env), "read", json!({ "path": "~/a.md" }));
    let r = file_of(&call);
    let exec = ExecuteComputerActionRequest {
        decision_id: r.decision_id,
        request_id: r.request_id,
        task_id: r.task_id,
        user_id: r.user_id,
        agent_id: r.agent_id,
        tool_ref: r.tool_ref,
        arguments: r.arguments,
        destination: r.destination,
        credential_handle: r.credential_handle,
        execution_token: r.execution_token,
    };
    let err = env
        .worker()
        .execute_computer_action(exec)
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::InvalidArgument, "unsupported_action")
    );
    assert_eq!(inputs(&env), []);
    assert_eq!(env.fixture.actions.events(), vec![]);
}

#[tokio::test]
async fn a_files_call_off_the_home_still_uses_object_storage() {
    let env = serve_actions(Some(actions::token_keys())).await;
    let write = json!({ "path": "notes.md", "content": "kept" });
    let written = run_file(&env, "write", write).await;
    assert!(written.get("error").is_none(), "{written}");
    let read = run_file(&env, "read", json!({ "path": "notes.md" })).await;
    assert_eq!(read["text"], "kept", "{read}");
    assert_eq!(inputs(&env), []);
    assert_eq!(env.fixture.f.store.rows().len(), 0, "no VM was placed");
}

#[tokio::test]
async fn a_home_call_without_vm_actions_is_computer_unavailable() {
    let env = serve().await;
    let call = file_call(None, "read", json!({ "path": "~/a.md" }));
    let err = env
        .worker()
        .execute_file_action(file_of(&call))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "computer_unavailable")
    );
}
