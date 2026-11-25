use super::*;
use common::actions::run_tool;
use computer_runtime::desktop::AgentOutput;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::packages::{DebEntry, PackageSource, PackageStore, PackagesMem};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const ROOT_TOOL: &str = "computer@1:exec_root";
const COMMAND: &str = "git push --force https://user:hunter2@host/repo.git";

fn root_args() -> serde_json::Value {
    json!({ "command": COMMAND, "timeout_s": 5 })
}

async fn set_root(e: &common::actions::Env<Fixture>, root_enabled: bool, expected_version: i32) {
    let change = Change {
        root_enabled,
        expected_version,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(USER, AGENT, &change)
        .await
        .unwrap();
}

#[tokio::test]
async fn exec_root_is_refused_while_root_is_off_and_consumes_nothing() {
    let e = env();
    let decision_id = "01ARZ3NDEKTSV4RRFFQ69G5FCF";
    e.actions.add_decision(USER, decision_id, decision());
    let call = common::actions::Call {
        decision_id: decision_id.into(),
        tool_ref: ROOT_TOOL.into(),
        arguments: root_args(),
        ..common::actions::Call::click()
    };
    let req = common::actions::signed_request(&call);
    let input = input_of(ROOT_TOOL, &root_args()).unwrap();
    let err = e.lifecycle.execute_action(&req, &input).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "root_not_enabled");
    assert_eq!(e.desktops.inputs().len(), 0);
    assert_eq!(e.actions.status_of(decision_id), None, "decision unused");
    assert_eq!(e.actions.events().len(), 0, "a refusal is not audited");

    // The same decision runs once root is on: nothing was consumed.
    set_root(&e, true, 0).await;
    let outcome = e.lifecycle.execute_action(&req, &input).await.unwrap();
    assert!(matches!(outcome, Outcome::Executed(_)));
    assert_eq!(
        e.actions.status_of(decision_id).as_deref(),
        Some("executed")
    );
}

#[tokio::test]
async fn exec_root_runs_audited_by_command_shape_when_root_is_on() {
    let e = env();
    set_root(&e, true, 0).await;
    run_tool(&e, ROOT_TOOL, root_args()).await.unwrap();
    let inputs = e.desktops.inputs();
    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0].kind, "exec_root");
    let events = e.actions.events();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].event_type, "tool.outcome");
    let audit = serde_json::to_string(&events[1].payload).unwrap();
    assert!(
        audit.contains("git"),
        "the program is in the shape: {audit}"
    );
    assert!(
        !audit.contains("hunter2") && !audit.contains("host/repo"),
        "{audit}"
    );
}

#[tokio::test]
async fn plain_exec_is_unaffected_by_root_being_off() {
    let e = env();
    run_tool(
        &e,
        "computer@1:exec",
        json!({ "command": "ls", "timeout_s": 5 }),
    )
    .await
    .unwrap();
    assert_eq!(e.desktops.inputs()[0].kind, "exec");
}

#[tokio::test]
async fn a_clean_exec_root_approves_the_deb_the_daemon_reports() {
    let mut e = env();
    let packages = Arc::new(PackagesMem::new());
    e.lifecycle = Arc::new(
        Lifecycle::new(
            e.f.store.clone(),
            e.f.driver.clone(),
            e.f.clock.clone(),
            common::IMAGE.into(),
        )
        .with_settings(e.f.store.clone())
        .with_desktops(e.desktops.clone())
        .with_locks(e.locks.clone() as Arc<dyn computer_runtime::control::LockStore>)
        .with_actions(e.actions.clone() as Arc<dyn ActionStore>)
        .with_packages(packages.clone()),
    );
    set_root(&e, true, 0).await;
    e.desktops.set_output(AgentOutput {
        result: br#"{"exit_code":0}"#.to_vec(),
        content_type: "application/json".into(),
        installed_debs: vec![DebEntry {
            package: "hello".into(),
            version: "1.0".into(),
            path: "/home/agent/hello.deb".into(),
            sha256: "ab".repeat(32),
        }],
    });
    run_tool(&e, ROOT_TOOL, root_args()).await.unwrap();
    let rows = packages.approved(USER).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].package, "hello");
    assert_eq!(rows[0].source, PackageSource::Deb);
}

fn tainted(e: &common::actions::Env<Fixture>) -> Vec<bool> {
    e.f.store.rows().iter().map(|r| r.root_tainted).collect()
}

#[tokio::test]
async fn an_exec_root_taints_the_vm_and_a_plain_exec_or_a_refused_one_does_not() {
    let e = env();
    run_tool(
        &e,
        "computer@1:exec",
        json!({ "command": "ls", "timeout_s": 5 }),
    )
    .await
    .unwrap();
    assert_eq!(tainted(&e), [false], "a plain exec runs no root");

    let input = input_of(ROOT_TOOL, &root_args()).unwrap();
    let call = common::actions::Call {
        tool_ref: ROOT_TOOL.into(),
        arguments: root_args(),
        ..common::actions::Call::click()
    };
    e.actions.add_decision(USER, &call.decision_id, decision());
    let req = common::actions::signed_request(&call);
    let err = e.lifecycle.execute_action(&req, &input).await.unwrap_err();
    assert_eq!(err.message(), "root_not_enabled");
    assert_eq!(tainted(&e), [false], "a refused exec_root runs nothing");

    set_root(&e, true, 0).await;
    assert_eq!(tainted(&e), [false], "saving the setting runs nothing");
    run_tool(&e, ROOT_TOOL, root_args()).await.unwrap();
    assert_eq!(tainted(&e), [true]);

    set_root(&e, false, 1).await;
    assert_eq!(tainted(&e), [true], "turning root off keeps the taint");
}

#[tokio::test]
async fn a_taint_that_cannot_be_written_refuses_the_exec_root_before_the_daemon_sees_it() {
    let e = env();
    set_root(&e, true, 0).await;
    let decision_id = "01ARZ3NDEKTSV4RRFFQ69G5FCF";
    e.actions.add_decision(USER, decision_id, decision());
    let call = common::actions::Call {
        decision_id: decision_id.into(),
        tool_ref: ROOT_TOOL.into(),
        arguments: root_args(),
        ..common::actions::Call::click()
    };
    let req = common::actions::signed_request(&call);
    let input = input_of(ROOT_TOOL, &root_args()).unwrap();
    e.f.store.fail_writes(Write::Taint, WriteFault::Lost, 1);
    let err = e.lifecycle.execute_action(&req, &input).await.unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(err.message(), "root_taint_not_recorded");
    assert_eq!(e.desktops.inputs().len(), 0, "nothing reached the daemon");
    assert_eq!(tainted(&e), [false]);
    assert_eq!(
        e.actions.status_of(decision_id).as_deref(),
        Some("released"),
        "the decision is released, not consumed"
    );

    let outcome = e.lifecycle.execute_action(&req, &input).await.unwrap();
    assert!(matches!(outcome, Outcome::Executed(_)));
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(tainted(&e), [true]);
}

/// #924: a Reset that cold-boots on a fresh disk while the `exec_root` is in flight (after the
/// taint write, before the send returns) clears the taint; the root command ran in that new
/// guest, so the taint must be written again once the send returns.
#[tokio::test(start_paused = true)]
async fn a_reset_that_settles_while_the_exec_root_is_in_flight_does_not_clear_the_taint() {
    let e = Arc::new(env());
    set_root(&e, true, 0).await;
    e.desktops.set_input_delay(Duration::from_secs(10));
    let task = {
        let e = e.clone();
        tokio::spawn(async move { run_tool(&e, ROOT_TOOL, root_args()).await })
    };
    // The task has written the taint and sits in the daemon call.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(tainted(&e), [true]);
    assert_eq!(e.desktops.inputs().len(), 0, "the input is still in flight");

    let reset = e.lifecycle.reset(&shared(USER)).await.unwrap();
    assert!(
        !reset.root_tainted,
        "the settle of the fresh boot clears it"
    );
    assert_eq!(tainted(&e), [false]);

    task.await.unwrap().unwrap();
    assert_eq!(e.desktops.inputs().len(), 1);
    assert_eq!(
        tainted(&e),
        [true],
        "the taint is written again after the send"
    );
}

#[tokio::test]
async fn a_failed_exec_root_send_still_leaves_the_vm_tainted() {
    let e = env();
    set_root(&e, true, 0).await;
    e.desktops.fail_on("agent_input_answer");
    run_tool(&e, ROOT_TOOL, root_args()).await.unwrap_err();
    assert_eq!(tainted(&e), [true]);
}
