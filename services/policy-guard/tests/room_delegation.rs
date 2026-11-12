//! Room delegation end to end (DB-gated on `DATABASE_URL`): in a room the current lead may
//! delegate to any other current member without `can_delegate_to`; nobody else in the room may,
//! the delegate may not delegate again, and 1:1 delegation is unchanged.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::room::{delegated_task, delegation, DelegatingPrincipals, Room};
use common::{connect, new_id, Harness, Seed};
use guard_proto::guard::v1::{ActionOutcome, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::MAX_DELEGATION_DEPTH;
use policy_guard::store::Store;

const NOT_LEAD: &str = "room_delegate_not_lead";
const NOT_MEMBER: &str = "room_delegate_not_member";
const DEPTH_EXCEEDED: &str = "room_delegation_depth_exceeded";

/// `seed`'s agent delegates to `to`.
async fn delegate(h: &Harness, seed: &Seed, to: &str) -> ActionOutcome {
    let req = delegation(seed, to, false);
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

fn verdict(out: &ActionOutcome) -> (Outcome, &str) {
    (out.outcome(), out.reason.as_str())
}

/// A room led by its first agent, a harness whose agents may delegate to nobody, and the lead's
/// task in the room.
async fn led_room() -> Option<(Room, Harness, Seed)> {
    let pool = connect().await?;
    let room = Room::new(pool.clone()).await;
    room.set_lead(&room.agents[0]).await;
    let lead = room.task(&room.agents[0], &new_id()).await;
    Some((room, Harness::new(Store::from_pool(pool)), lead))
}

#[tokio::test]
async fn lead_delegates_to_a_member_without_can_delegate_to() {
    let Some((room, h, lead)) = led_room().await else {
        return;
    };
    let out = delegate(&h, &lead, &room.agents[1]).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "delegate_allow"));
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn non_lead_member_is_denied() {
    let Some((room, mut h, lead)) = led_room().await else {
        return;
    };
    h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: room.agents.clone(),
    });
    let b = room.task(&room.agents[1], &new_id()).await;
    for to in [&room.agents[0], &room.agents[2]] {
        assert_eq!(
            verdict(&delegate(&h, &b, to).await),
            (Outcome::Block, NOT_LEAD)
        );
    }
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn non_member_and_self_are_denied() {
    let Some((room, mut h, lead)) = led_room().await else {
        return;
    };
    let outsider = room.sibling().await;
    let mut targets = outsider.agents.clone();
    targets.push(room.agents[0].clone());
    h.deps.principals = Arc::new(DelegatingPrincipals { targets });
    for to in [&outsider.agents[0], &room.agents[0]] {
        let out = delegate(&h, &lead, to).await;
        assert_eq!(verdict(&out), (Outcome::Block, NOT_MEMBER));
    }
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn lead_change_moves_the_right_to_the_new_lead() {
    let Some((room, h, old)) = led_room().await else {
        return;
    };
    room.set_lead(&room.agents[1]).await;
    let new = room.task(&room.agents[1], &new_id()).await;
    let out = delegate(&h, &old, &room.agents[2]).await;
    assert_eq!(verdict(&out), (Outcome::Block, NOT_LEAD));
    let out = delegate(&h, &new, &room.agents[2]).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "delegate_allow"));
    room.cleanup(&old).await;
}

#[tokio::test]
async fn member_added_later_is_covered() {
    let Some((mut room, h, lead)) = led_room().await else {
        return;
    };
    let late = room.add_member().await;
    let out = delegate(&h, &lead, &late).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "delegate_allow"));
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn task_delegated_from_a_room_cannot_delegate() {
    let Some((room, mut h, lead)) = led_room().await else {
        return;
    };
    h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: room.agents.clone(),
    });
    let chain = new_id();
    let child = delegated_task(&lead, &room.agents[1], Some(&chain), 1).await;
    let out = delegate(&h, &child, &room.agents[2]).await;
    assert_eq!(verdict(&out), (Outcome::Block, DEPTH_EXCEEDED));
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn room_task_without_a_chain_follows_the_room_rules() {
    let Some((room, mut h, lead)) = led_room().await else {
        return;
    };
    let outsider = room.sibling().await;
    h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: vec![outsider.agents[0].clone(), room.agents[2].clone()],
    });
    let check = room.unchained_task(&room.agents[0]).await;
    let out = delegate(&h, &check, &outsider.agents[0]).await;
    assert_eq!(verdict(&out), (Outcome::Block, NOT_MEMBER));
    let out = delegate(&h, &check, &room.agents[1]).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "delegate_allow"));
    let child = delegated_task(&check, &room.agents[1], None, 1).await;
    let out = delegate(&h, &child, &room.agents[2]).await;
    assert_eq!(verdict(&out), (Outcome::Block, DEPTH_EXCEEDED));
    room.cleanup(&lead).await;
}

#[tokio::test]
async fn one_to_one_delegation_is_unchanged() {
    let Some(pool) = connect().await else { return };
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    let top = Seed::new(pool).await;
    let worker = top.sibling().await;
    let denied = delegate(&h, &top, &worker.agent).await;
    assert_eq!(
        verdict(&denied),
        (Outcome::Block, "delegate_target_not_allowed")
    );
    h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: vec![worker.agent.clone()],
    });
    let allowed = delegate(&h, &top, &worker.agent).await;
    assert_eq!(verdict(&allowed), (Outcome::Allow, "delegate_allow"));
    let child = delegated_task(&top, &new_id(), None, MAX_DELEGATION_DEPTH - 1).await;
    let out = delegate(&h, &child, &worker.agent).await;
    assert_eq!(verdict(&out), (Outcome::Allow, "delegate_allow"));
    let grandchild = delegated_task(&child, &new_id(), None, MAX_DELEGATION_DEPTH).await;
    let out = delegate(&h, &grandchild, &worker.agent).await;
    assert_eq!(verdict(&out), (Outcome::Block, "delegation_depth_exceeded"));
    top.cleanup().await;
}
