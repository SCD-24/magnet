//! Real-container tests of `AgentInput` and execution tokens on the agent VM image (#191). They
//! share the VM setup and in-VM helpers of `image.rs` through `image_common`, which documents the
//! environment and the skipping rules.

#![allow(clippy::too_many_lines, clippy::result_large_err)]

#[path = "image_input/desktop_programs.rs"]
mod desktop_programs;
#[path = "image_input/exec_options.rs"]
mod exec_options;
mod image_common;
#[path = "image_input/jobs.rs"]
mod jobs;
#[path = "image_input/keys.rs"]
mod keys;
#[path = "image_input/programs.rs"]
mod programs;
#[path = "image_input/verify_repo_facts.rs"]
mod verify_repo_facts;
#[path = "image_input/verify_scripts.rs"]
mod verify_scripts;
#[path = "image_input/workspaces.rs"]
mod workspaces;
#[path = "image_input/workspaces_safety.rs"]
mod workspaces_safety;

use guard_proto::vmdaemon::v1::{AgentInputRequest, SetControlRequest};
use image_common::*;
use tonic::{Code, Status};

/// First display of this target's range (see [`image_common::next_display`]).
const DISPLAY_BASE: i32 = 200;

async fn set_control(vm: &Vm, id: &str, held_by_user: bool) {
    client(vm, Who::Runtime)
        .await
        .unwrap()
        .set_control(SetControlRequest {
            agent_id: id.to_string(),
            held_by_user,
        })
        .await
        .unwrap_or_else(|e| panic!("SetControl({id}) failed: {e}"));
}

/// `AgentInput` as the Computer Runtime, authorised: the VM is made to trust the guard key and the
/// input carries its own action token (a fresh decision per call).
async fn agent_input(
    vm: &Vm,
    id: &str,
    display: i32,
    kind: &str,
    args: &[&str],
) -> Result<(), Status> {
    keys::trust_guard(vm).await;
    let did = format!("dec-{}", new_agent());
    agent_input_with(vm, keys::signed_request(id, display, kind, args, &did)).await
}

async fn agent_input_with(vm: &Vm, request: AgentInputRequest) -> Result<(), Status> {
    client(vm, Who::Runtime)
        .await?
        .agent_input(request)
        .await
        .map(|_| ())
}

/// Where the X pointer of the agent's desktop is, read as the agent itself.
fn pointer(vm: &Vm, id: &str, display: i32) -> String {
    as_agent_x(vm, id, display, "xdotool getmouselocation").must("xdotool getmouselocation")
}

#[tokio::test]
async fn agent_input_is_refused_and_logged_while_the_user_holds_the_lock() {
    let Some(vm) = vm(Role::Shared) else { return };
    let id = new_agent();
    let display = next_display();
    ensure_on(&vm, &id, false, display).await;
    // Xvfb listens before the unix socket check passes; wait until X answers.
    wait_until("the X server to answer", || {
        as_agent_x(&vm, &id, display, "xdotool getmouselocation").ok()
    });

    // The agent drives while the lock is free.
    agent_input(&vm, &id, display, "move", &["120", "130"])
        .await
        .unwrap_or_else(|e| panic!("AgentInput move failed: {e}"));
    assert!(pointer(&vm, &id, display).starts_with("x:120 y:130"));

    // The user takes the lock: agent input is refused with control_held_by_user and does nothing.
    set_control(&vm, &id, true).await;
    for (kind, args) in [
        ("move", vec!["300", "310"]),
        ("click", vec!["1"]),
        ("type", vec!["hello"]),
        ("key", vec!["ctrl+l"]),
    ] {
        let err = agent_input(&vm, &id, display, kind, &args)
            .await
            .expect_err("agent input must be refused while the user holds the lock");
        assert_eq!(err.code(), Code::FailedPrecondition, "{kind}: {err}");
        assert_eq!(err.message(), "control_held_by_user", "{kind}");
    }
    assert!(
        pointer(&vm, &id, display).starts_with("x:120 y:130"),
        "the refused move still moved the pointer"
    );
    let log = sh(
        &vm,
        "journalctl -u vm-daemon --no-pager -o cat | grep control_held_by_user",
    )
    .must("journal line for the refusal");
    assert!(
        log.contains(&user_of(&id)),
        "the refusal log names the agent user: {log}"
    );

    // Handing the lock back lets the agent drive again.
    set_control(&vm, &id, false).await;
    agent_input(&vm, &id, display, "move", &["300", "310"])
        .await
        .unwrap_or_else(|e| panic!("AgentInput after release failed: {e}"));
    assert!(pointer(&vm, &id, display).starts_with("x:300 y:310"));
    stop(&vm, &id).await;
}
