//! Sub-agent spawn and rooms end to end (DB-gated on `DATABASE_URL`): a task that runs in a room,
//! whether or not it is in a conversation chain, and a task delegated out of a room may spawn, but
//! never grant the rooms tool (`spawn_room_grant_refused`); a task outside any room may spawn,
//! delegated or not.
#![allow(clippy::result_large_err)]
mod common;

use common::room::{delegated_task, Room};
use common::{connect, new_id, Harness, Seed, MESSAGE_TEXT_SHA256};
use guard_proto::guard::v1::{ActionKind, ActionOutcome, ActionRequest, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::SPAWN_SUBAGENT_TOOL_REF;
use policy_guard::store::Store;

const ROOM_GRANT_REFUSED: &str = "spawn_room_grant_refused";
/// The `tools` of a spawn asking to read the room.
const ROOMS_READ: &str = r#"[{"actions":["read"],"tool_id":"rooms"}]"#;
/// Delegation depth of a task one delegation below a top-level task.
const DELEGATED_DEPTH: i32 = 1;

/// A `SPAWN_SUBAGENT` of `seed`'s agent asking for `tools`, as agent-runtime proposes it: only
/// the hashes of the brief and name, and the parent agent as destination.
fn spawn_request(seed: &Seed, tools: &str) -> ActionRequest {
    let arguments = format!(
        r#"{{"brief_sha256":"{MESSAGE_TEXT_SHA256}","isolation":null,"name_sha256":"{MESSAGE_TEXT_SHA256}","skills":[],"tools":{tools}}}"#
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
    spawn_with(h, seed, "[]").await
}

async fn spawn_with(h: &Harness, seed: &Seed, tools: &str) -> ActionOutcome {
    let req = spawn_request(seed, tools);
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

fn verdict(out: &ActionOutcome) -> (Outcome, &str) {
    (out.outcome(), out.reason.as_str())
}

/// Room work may spawn with no tools and is refused the rooms tool.
async fn assert_room_spawns(h: &Harness, task: &Seed) {
    let out = spawn(h, task).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "spawn_allow"));
    let out = spawn_with(h, task, ROOMS_READ).await;
    assert_eq!(verdict(&out), (Outcome::Block, ROOM_GRANT_REFUSED));
}

#[tokio::test]
async fn a_room_task_spawns_without_the_rooms_tool_with_or_without_a_chain() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let chained = room.task(&room.agents[0], &new_id()).await;
    let unchained = room.unchained_task(&room.agents[0]).await;
    for task in [&chained, &unchained] {
        assert_room_spawns(&h, task).await;
    }
    room.cleanup(&chained).await;
}

#[tokio::test]
async fn a_task_delegated_out_of_a_room_spawns_without_the_rooms_tool() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let chain = new_id();
    let lead = room.task(&room.agents[0], &chain).await;
    let chained = delegated_task(&lead, &room.agents[1], Some(&chain), DELEGATED_DEPTH).await;
    let check = room.unchained_task(&room.agents[0]).await;
    let unchained = delegated_task(&check, &room.agents[1], None, DELEGATED_DEPTH).await;
    for task in [&chained, &unchained] {
        assert_room_spawns(&h, task).await;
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
