//! The wake-target gate end to end (DB-gated on `DATABASE_URL`): `computer@1:list_wakes` and
//! `computer@1:cancel_wake` may name another agent's wakes (`agent_id`) only where the caller may
//! delegate to that agent: the room lead to another member, outside a room an agent in its
//! `can_delegate_to`. Every refusal has one reason, for an existing agent and an unknown id alike.
#![allow(clippy::result_large_err)]
mod common;

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;
use common::room::{delegated_task, Room};
use common::{connect, new_id, Harness, Seed, DEF_VERSION};
use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, AgentPrincipal, GetAgentPrincipalRequest, ListGrantsRequest,
    ListGrantsResponse, Outcome,
};
use policy_guard::api::propose_action;
use policy_guard::clients::{ClientError, Principals};
use policy_guard::store::Store;

const NOT_ALLOWED: &str = "wake_target_not_allowed";
const LIST: &str = "computer@1:list_wakes";
const CANCEL: &str = "computer@1:cancel_wake";

/// Principals that may delegate to `targets`; ids in `not_owned` are not the user's agents.
struct WakePrincipals {
    targets: Vec<String>,
    not_owned: HashSet<String>,
}

#[async_trait]
impl Principals for WakePrincipals {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError> {
        if self.not_owned.contains(&req.agent_id) {
            return Err(ClientError::NotFound);
        }
        Ok(AgentPrincipal {
            agent_id: req.agent_id,
            user_id: req.user_id,
            status: "active".into(),
            active_definition_version: DEF_VERSION.to_string(),
            can_delegate_to: self.targets.clone(),
            handle: String::new(),
        })
    }

    async fn list_grants(&self, _: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError> {
        Ok(ListGrantsResponse { grants: vec![] })
    }
}

fn principals(targets: &[&String], not_owned: &[&String]) -> Arc<WakePrincipals> {
    Arc::new(WakePrincipals {
        targets: targets.iter().map(|s| (*s).clone()).collect(),
        not_owned: not_owned.iter().map(|s| (*s).clone()).collect(),
    })
}

/// A `tool_ref` call by `seed`'s agent with `agent_id` (none when `None`).
fn wake_call(seed: &Seed, tool_ref: &str, agent_id: Option<&str>) -> ActionRequest {
    let mut req = seed.computer_request();
    req.tool_ref = tool_ref.into();
    req.arguments = match (tool_ref, agent_id) {
        (CANCEL, Some(id)) => format!(r#"{{"agent_id":"{id}","wake_id":"w1"}}"#),
        (CANCEL, None) => r#"{"wake_id":"w1"}"#.to_string(),
        (_, Some(id)) => format!(r#"{{"agent_id":"{id}"}}"#),
        (_, None) => "{}".to_string(),
    }
    .into_bytes();
    req
}

async fn propose(
    h: &Harness,
    seed: &Seed,
    tool_ref: &str,
    agent_id: Option<&str>,
) -> ActionOutcome {
    let req = wake_call(seed, tool_ref, agent_id);
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

/// Asserts the gate refuses (`blocked`) or lets through every wake ref naming `agent_id`.
async fn expect(h: &Harness, seed: &Seed, agent_id: Option<&str>, blocked: bool) {
    for tool_ref in [LIST, CANCEL] {
        let out = propose(h, seed, tool_ref, agent_id).await;
        let refused = (out.outcome(), out.reason.as_str()) == (Outcome::Block, NOT_ALLOWED);
        assert_eq!(
            refused,
            blocked,
            "{tool_ref} {agent_id:?}: {:?} {}",
            out.outcome(),
            out.reason
        );
        if blocked {
            assert_eq!(out.stage, "hard_rules", "{tool_ref}");
        }
    }
}

/// A room led by its first agent and the lead's task in the room.
async fn led_room() -> Option<(Room, Harness, Seed)> {
    let pool = connect().await?;
    let room = Room::new(pool.clone()).await;
    room.set_lead(&room.agents[0]).await;
    let lead = room.task(&room.agents[0], &new_id()).await;
    Some((room, Harness::new(Store::from_pool(pool)), lead))
}

#[tokio::test]
async fn own_wakes_pass_the_gate() {
    let Some(pool) = connect().await else { return };
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    h.deps.principals = principals(&[], &[]);
    let seed = Seed::new(pool).await;
    expect(&h, &seed, None, false).await;
    expect(&h, &seed, Some(&seed.agent.clone()), false).await;
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn room_lead_may_name_a_member_and_nobody_else_may() {
    let Some((room, mut h, lead)) = led_room().await else {
        return;
    };
    let outsider = room.sibling().await;
    // can_delegate_to lists everyone: in a room only the room rule counts.
    let everyone: Vec<&String> = room.agents.iter().chain(&outsider.agents).collect();
    h.deps.principals = principals(&everyone, &[]);
    expect(&h, &lead, Some(&room.agents[1]), false).await;
    expect(&h, &lead, Some(&outsider.agents[0]), true).await;
    let member = room.task(&room.agents[1], &new_id()).await;
    expect(&h, &member, Some(&room.agents[0]), true).await;
    expect(&h, &member, Some(&room.agents[2]), true).await;
    // The member's own wakes still pass.
    expect(&h, &member, None, false).await;
    let unknown = new_id();
    expect(&h, &lead, Some(&unknown), true).await;
    expect(&h, &lead, Some("not-a-ulid"), true).await;
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn outside_a_room_can_delegate_to_decides() {
    let Some(pool) = connect().await else { return };
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    let top = Seed::new(pool).await;
    let worker = top.sibling().await;
    let other = top.sibling().await;
    h.deps.principals = principals(&[&worker.agent], &[]);
    expect(&h, &top, Some(&worker.agent), false).await;
    expect(&h, &top, Some(&other.agent), true).await;
    // An id that exists nowhere is refused exactly like an existing agent it may not name.
    let unknown = new_id();
    let a = propose(&h, &top, CANCEL, Some(&other.agent)).await;
    let b = propose(&h, &top, CANCEL, Some(&unknown)).await;
    assert_eq!(
        (a.outcome(), a.reason.as_str(), a.stage.as_str()),
        (Outcome::Block, NOT_ALLOWED, "hard_rules")
    );
    assert_eq!(
        (b.outcome(), b.reason.as_str(), b.stage.as_str()),
        (a.outcome(), NOT_ALLOWED, "hard_rules")
    );
    top.cleanup_with_executions().await;
}

#[tokio::test]
async fn another_users_agent_is_refused_even_when_listed() {
    let Some(pool) = connect().await else { return };
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    let top = Seed::new(pool.clone()).await;
    let stranger = Seed::new(pool).await;
    // Listed in can_delegate_to, but the registry does not find it for this user.
    h.deps.principals = principals(&[&stranger.agent], &[&stranger.agent]);
    expect(&h, &top, Some(&stranger.agent), true).await;
    top.cleanup_with_executions().await;
    stranger.cleanup().await;
}

#[tokio::test]
async fn task_delegated_out_of_a_room_may_name_nobody() {
    let Some((room, mut h, lead)) = led_room().await else {
        return;
    };
    let all: Vec<&String> = room.agents.iter().collect();
    h.deps.principals = principals(&all, &[]);
    let child = delegated_task(&lead, &room.agents[1], Some(&new_id()), 1).await;
    expect(&h, &child, Some(&room.agents[2]), true).await;
    expect(&h, &child, None, false).await;
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn a_malformed_agent_id_is_refused() {
    let Some(pool) = connect().await else { return };
    let h = Harness::new(Store::from_pool(pool.clone()));
    let seed = Seed::new(pool).await;
    for args in [r#"{"agent_id":null}"#, r#"{"agent_id":7}"#] {
        let mut req = wake_call(&seed, LIST, None);
        req.arguments = args.as_bytes().to_vec();
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_eq!(
            (out.outcome(), out.reason.as_str()),
            (Outcome::Block, NOT_ALLOWED),
            "{args}"
        );
    }
    seed.cleanup_with_executions().await;
}
