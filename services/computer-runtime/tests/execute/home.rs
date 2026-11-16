//! Home inputs (`files@1` on a `~/` path) need no desktop; during a hold home reads run and home
//! changes are refused; a VM off the target image refuses them before the claim; and the audit
//! names the files tool and the action.

use super::*;
use common::actions::{run_tool, Env};
use computer_runtime::desktop::AgentOutput;
use computer_runtime::lifecycle::Lifecycle;
use serde_json::{json, Value};

const READ: &str = "files@1:read";
const WRITE: &str = "files@1:write";
/// The image version a deploy moved the target to, after the VM booted from `common::IMAGE`.
const TARGET: &str = "img-2";

fn read_args() -> Value {
    json!({ "path": "~/repos/app/src/a.ts" })
}

fn write_args() -> Value {
    json!({ "path": "~/notes.txt", "content": "hi" })
}

async fn take_over(e: &Env<Fixture>) {
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
}

/// The `tool.outcome` payload of the last audit.
fn last_audit(e: &Env<Fixture>) -> Value {
    let events = e.actions.events();
    let outcome = events
        .iter()
        .rev()
        .find(|ev| ev.event_type == "tool.outcome");
    outcome.unwrap().payload.clone()
}

#[tokio::test]
async fn a_home_read_runs_with_no_desktop_started() {
    let e = env();
    run_tool(&e, READ, read_args()).await.unwrap();
    let inputs = e.desktops.inputs();
    assert_eq!(inputs.len(), 1);
    assert_eq!(
        (inputs[0].kind.as_str(), inputs[0].display),
        ("home_read", 0)
    );
    assert!(e.desktops.calls().iter().all(|c| c.op != "ensure"));
}

#[tokio::test]
async fn during_a_hold_a_home_read_runs_and_a_home_write_is_refused() {
    let e = env();
    run_tool(&e, READ, read_args()).await.unwrap();
    take_over(&e).await;
    let err = run_tool(&e, WRITE, write_args()).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(refusal(&e), ["control_held_by_user"]);
    run_tool(&e, READ, read_args()).await.unwrap();
    let kinds: Vec<String> = e.desktops.inputs().into_iter().map(|i| i.kind).collect();
    assert_eq!(kinds, ["home_read", "home_read"]);
}

#[tokio::test]
async fn the_fake_daemon_lets_home_reads_through_a_hold_and_refuses_home_writes() {
    let e = env();
    e.desktops.hold_for_user(true);
    run_tool(&e, READ, read_args()).await.unwrap();
    let err = run_tool(&e, WRITE, write_args()).await.unwrap_err();
    assert_eq!(err.message(), "control_held_by_user");
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn a_vm_off_the_target_image_answers_vm_image_outdated_and_claims_nothing() {
    let mut e = env();
    run_tool(&e, READ, read_args()).await.unwrap();
    let events = e.actions.events().len();
    e.lifecycle = Arc::new(
        Lifecycle::new(
            e.f.store.clone(),
            e.f.driver.clone(),
            e.f.clock.clone(),
            TARGET.into(),
        )
        .with_settings(e.f.store.clone())
        .with_desktops(e.desktops.clone())
        .with_locks(e.locks.clone() as Arc<dyn computer_runtime::control::LockStore>)
        .with_actions(e.actions.clone() as Arc<dyn ActionStore>),
    );
    let decision_id = "01ARZ3NDEKTSV4RRFFQ69G5FCH";
    e.actions.add_decision(USER, decision_id, decision());
    let call = common::actions::Call {
        decision_id: decision_id.into(),
        tool_ref: READ.into(),
        arguments: read_args(),
        ..common::actions::Call::click()
    };
    let req = common::actions::signed_request(&call);
    let input = input_of(READ, &read_args()).unwrap();
    let err = e.lifecycle.execute_action(&req, &input).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "vm_image_outdated");
    assert_eq!(e.actions.status_of(decision_id), None, "decision unused");
    assert_eq!(e.actions.events().len(), events, "a refusal is not audited");
    assert_eq!(e.desktops.inputs().len(), 1);
}

#[tokio::test]
async fn the_audit_names_the_files_tool_and_the_action() {
    let e = env();
    run_tool(&e, WRITE, write_args()).await.unwrap();
    let audit = last_audit(&e);
    assert_eq!(audit["callShape"]["program"], "files", "{audit}");
    assert_eq!(audit["callShape"]["names"], json!(["write"]), "{audit}");
    assert_eq!(audit["status"], "ok", "{audit}");
    let text = audit.to_string();
    assert!(
        !text.contains("notes.txt") && !text.contains("hi\""),
        "{text}"
    );
}

#[tokio::test]
async fn an_error_body_is_audited_as_that_error() {
    let e = env();
    e.desktops.set_output(AgentOutput {
        result: br#"{"error":"not_found"}"#.to_vec(),
        content_type: "application/json".into(),
        ..Default::default()
    });
    run_tool(&e, READ, read_args()).await.unwrap();
    let audit = last_audit(&e);
    assert_eq!(audit["status"], "error", "{audit}");
    assert_eq!(audit["errorClass"], "not_found", "{audit}");
}
