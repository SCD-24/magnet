//! Sub-agent spawn and rooms end to end (DB-gated on `DATABASE_URL`): no task that runs in a room
//! may spawn, whether or not it is in a conversation chain, and neither may a task delegated out
//! of a room; a task outside any room may, delegated or not.
#![allow(clippy::result_large_err)]
mod common;

use common::room::{delegated_task, Room};
use common::{connect, new_id, Harness, Seed, MESSAGE_TEXT_SHA256};
use guard_proto::guard::v1::{ActionKind, ActionOutcome, ActionRequest, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::SPAWN_SUBAGENT_TOOL_REF;
use policy_guard::store::Store;

const NOT_IN_ROOMS: &str = "spawn_not_in_rooms";
/// Delegation depth of a task one delegation below a top-level task.
const DELEGATED_DEPTH: i32 = 1;

/// A `SPAWN_SUBAGENT` of `seed`'s agent asking for no tools, as agent-runtime proposes it: only
/// the hashes of the brief and name, and the parent agent as destination.
fn spawn_request(seed: &Seed) -> ActionRequest {
    let arguments = format!(
        r#"{{"brief_sha256":"{MESSAGE_TEXT_SHA256}","isolation":null,"name_sha256":"{MESSAGE_TEXT_SHA256}","skills":[],"tools":[]}}"#
    );
    ActionRequest {
        kind: ActionKind::SpawnSubagent as i32,
        tool_ref: SPAWN_SUBAGENT_TOOL_REF.into(),
        arguments: arguments.into_bytes(),
        destination: format!("agent:{}", seed.agent),
        credential_handle: String::new(),
        ..seed.request()
    }
}

async fn spawn(h: &Harness, seed: &Seed) -> ActionOutcome {
    let req = spawn_request(seed);
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

fn verdict(out: &ActionOutcome) -> (Outcome, &str) {
    (out.outcome(), out.reason.as_str())
}

#[tokio::test]
async fn a_room_task_cannot_spawn_with_or_without_a_chain() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let chained = room.task(&room.agents[0], &new_id()).await;
    let unchained = room.unchained_task(&room.agents[0]).await;
    for task in [&chained, &unchained] {
        let out = spawn(&h, task).await;
        assert_eq!(verdict(&out), (Outcome::Block, NOT_IN_ROOMS));
    }
    room.cleanup(&chained).await;
}

#[tokio::test]
async fn a_task_delegated_out_of_a_room_cannot_spawn() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let chain = new_id();
    let lead = room.task(&room.agents[0], &chain).await;
    let chained = delegated_task(&lead, &room.agents[1], Some(&chain), DELEGATED_DEPTH).await;
    let check = room.unchained_task(&room.agents[0]).await;
    let unchained = delegated_task(&check, &room.agents[1], None, DELEGATED_DEPTH).await;
    for task in [&chained, &unchained] {
        let out = spawn(&h, task).await;
        assert_eq!(verdict(&out), (Outcome::Block, NOT_IN_ROOMS));
    }
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn a_task_delegated_outside_any_room_may_spawn() {
    let Some(pool) = connect().await else { return };
    let h = Harness::new(Store::from_pool(pool.clone()));
    let top = Seed::new(pool).await;
    let child = delegated_task(&top, &new_id(), None, DELEGATED_DEPTH).await;
    let out = spawn(&h, &child).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "spawn_allow"));
    top.cleanup().await;
}

#[tokio::test]
async fn a_task_outside_any_room_may_spawn() {
    let Some(pool) = connect().await else { return };
    let h = Harness::new(Store::from_pool(pool.clone()));
    let seed = Seed::new(pool).await;
    let out = spawn(&h, &seed).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "spawn_allow"));
    seed.cleanup().await;
}
