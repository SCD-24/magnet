//! A control-free input during a hold uses the VM as it is: it never wakes, renews or resets the
//! machine the user is working on.

use super::*;
use common::actions::{run_tool, start_web, Env};
use computer_runtime::machine::VmState;
use serde_json::json;

async fn take_over(e: &Env<Fixture>) {
    let c = &e.lifecycle.control;
    c.apply(USER, AGENT, Action::TakeOver, None).await.unwrap();
}

/// The three control-free inputs run, and the VM and its program are left exactly as they were.
async fn assert_runs_and_disturbs_nothing(e: &Env<Fixture>) {
    let before = e.f.store.rows().remove(0);
    let inputs = e.desktops.inputs().len();
    for (tool, arguments) in [
        ("computer@1:list_programs", json!({})),
        ("computer@1:program_logs", json!({ "name": "web" })),
        ("computer@1:stop_program", json!({ "name": "other" })),
    ] {
        run_tool(e, tool, arguments).await.unwrap();
    }
    assert_eq!(e.desktops.inputs().len(), inputs + 3);
    assert_eq!(e.f.driver.count("reset"), 0);
    let after = e.f.store.rows().remove(0);
    assert_eq!(after.state, VmState::Running);
    assert_eq!(after.image_digest, before.image_digest);
    assert_eq!(e.desktops.running_programs(AGENT), ["web"]);
    assert_eq!(e.programs.rows().len(), 1);
}

#[tokio::test]
async fn a_hold_with_renewal_due_leaves_the_vm_and_its_programs_untouched() {
    let e = env();
    start_web(&e).await;
    take_over(&e).await;
    let id = e.f.store.rows()[0].id.clone();
    e.f.driver.set_renewal_due(&id);
    assert_runs_and_disturbs_nothing(&e).await;
}

#[tokio::test]
async fn a_hold_with_an_image_rebuild_due_leaves_the_vm_and_its_programs_untouched() {
    let e = env();
    e.f.driver.set_image_digest(Some("digest-a"));
    start_web(&e).await;
    take_over(&e).await;
    e.f.driver.set_image_digest(Some("digest-b"));
    assert_runs_and_disturbs_nothing(&e).await;
}

/// The renewal stays for after the hold: the same input outside a hold renews as it always did.
#[tokio::test]
async fn outside_a_hold_the_same_input_still_renews() {
    let e = env();
    start_web(&e).await;
    let id = e.f.store.rows()[0].id.clone();
    e.f.driver.set_renewal_due(&id);
    run_tool(&e, "computer@1:list_programs", json!({}))
        .await
        .unwrap();
    assert_eq!(e.f.driver.count("reset"), 1);
}

#[tokio::test]
async fn an_expired_identity_during_a_hold_answers_the_daemons_failure_and_does_not_reset() {
    let e = env();
    start_web(&e).await;
    take_over(&e).await;
    let id = e.f.store.rows()[0].id.clone();
    e.f.driver.set_renewal_due(&id);
    e.desktops.fail_on("agent_input");
    let err = run_tool(&e, "computer@1:list_programs", json!({}))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "driver_failed")
    );
    assert_eq!(e.f.driver.count("reset"), 0);
    assert_eq!(e.f.store.rows()[0].state, VmState::Running);
}

#[tokio::test]
async fn a_hold_on_a_vm_that_is_not_running_answers_vm_not_running_and_does_not_wake_it() {
    let e = env();
    start_web(&e).await;
    take_over(&e).await;
    e.lifecycle.sleep(&shared(USER)).await.unwrap();
    let err = run_tool(&e, "computer@1:list_programs", json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.message(), "vm_not_running");
    assert_eq!(e.f.driver.count("resume"), 0);
    assert_eq!(e.f.store.rows()[0].state, VmState::Paused);
}

#[tokio::test]
async fn a_hold_with_no_vm_answers_vm_not_running_and_creates_none() {
    let e = env();
    take_over(&e).await;
    let err = run_tool(&e, "computer@1:list_programs", json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.message(), "vm_not_running");
    assert_eq!(e.f.store.rows().len(), 0);
}
