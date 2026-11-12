//! Room-chain approval scopes end to end (DB-gated on `DATABASE_URL`): one consumed approval of a
//! tainted agent message lifts the taint ASK for later messages of the same user, room and chain
//! to room members, and nothing else.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::room::{delegation, tainted_message, DelegatingPrincipals, Room};
use common::{connect, new_id, Harness, Seed};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::GateMode;
use policy_guard::eval::REASON_HANDOFF_LIFTED;
use policy_guard::store::Store;
use sqlx::PgPool;

const SCOPE_TABLE: &str = "policy.room_chain_approval";
const REASON_ROOM_CHAIN_APPROVED: &str = "room_chain_approved";
const REASON_TAINTED: &str = "tainted_input";

async fn propose(h: &Harness, seed: &Seed, req: ActionRequest) -> ActionOutcome {
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

/// The recorded decision `(outcome, reason)` of `decision_id`.
async fn recorded(seed: &Seed, decision_id: &str) -> (String, String) {
    let mut tx = seed.tx().await;
    let row =
        sqlx::query_as("SELECT outcome, reason FROM policy.policy_decision WHERE id = $1::text")
            .bind(decision_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    row
}

/// Asserts `out` is an ASK for taint and that the stored decision row says the same.
async fn assert_asks(seed: &Seed, out: &ActionOutcome) {
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.reason, REASON_TAINTED);
    assert_eq!(recorded(seed, &out.decision_id).await.0, "ask");
}

/// Room `R` (members A,B,C) with a live scope for chain `chain`: A's tainted message to B was
/// approved and its retry consumed the approval.
async fn live_scope(pool: &PgPool, chain: &str) -> (Room, Harness, Seed) {
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool.clone()));
    let a = room.task(&room.agents[0], chain).await;
    let req = tainted_message(&a, &room.agents[1]);
    assert_eq!(propose(&h, &a, req.clone()).await.outcome(), Outcome::Ask);
    a.set_approval_status(&req.request_id, "approved").await;
    assert_eq!(propose(&h, &a, req).await.outcome(), Outcome::Allow);
    (room, h, a)
}

#[tokio::test]
async fn scope_is_written_only_when_the_approval_is_consumed() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let a = room.task(&room.agents[0], &new_id()).await;
    let req = tainted_message(&a, &room.agents[1]);
    let asked = propose(&h, &a, req.clone()).await;
    assert_asks(&a, &asked).await;
    assert_eq!(a.count_rows(SCOPE_TABLE).await, 0);
    a.set_approval_status(&req.request_id, "approved").await;
    assert_eq!(a.count_rows(SCOPE_TABLE).await, 0);
    assert_eq!(propose(&h, &a, req).await.outcome(), Outcome::Allow);
    assert_eq!(a.count_rows(SCOPE_TABLE).await, 1);
    let mut tx = a.tx().await;
    let (same_expiry,): (bool,) = sqlx::query_as(
        "SELECT s.expires_at = p.expires_at FROM policy.room_chain_approval s \
         JOIN policy.approval p ON p.id = s.approval_id WHERE p.id = $1::text",
    )
    .bind(&asked.approval_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert!(same_expiry);
    room.cleanup(&a).await;
}

#[tokio::test]
async fn next_hop_to_another_member_of_the_chain_is_allowed() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, h, a) = live_scope(&pool, &chain).await;
    let b = room.task(&room.agents[1], &chain).await;
    let out = propose(&h, &b, tainted_message(&b, &room.agents[2])).await;
    assert_eq!(out.outcome(), Outcome::Allow);
    assert_eq!(out.reason, REASON_ROOM_CHAIN_APPROVED);
    let (outcome, reason) = recorded(&b, &out.decision_id).await;
    assert_eq!(
        (outcome.as_str(), reason.as_str()),
        ("allow", REASON_ROOM_CHAIN_APPROVED)
    );
    room.cleanup(&a).await;
}

#[tokio::test]
async fn other_chain_in_the_same_room_still_asks() {
    let Some(pool) = connect().await else { return };
    let (room, h, a) = live_scope(&pool, &new_id()).await;
    let b = room.task(&room.agents[1], &new_id()).await;
    assert_asks(
        &b,
        &propose(&h, &b, tainted_message(&b, &room.agents[2])).await,
    )
    .await;
    room.cleanup(&a).await;
}

#[tokio::test]
async fn other_room_with_the_same_chain_still_asks() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, h, a) = live_scope(&pool, &chain).await;
    let other = room.sibling().await;
    let x = other.task(&other.agents[0], &chain).await;
    assert_asks(
        &x,
        &propose(&h, &x, tainted_message(&x, &other.agents[1])).await,
    )
    .await;
    other.cleanup(&x).await;
    room.cleanup(&a).await;
}

#[tokio::test]
async fn recipient_outside_the_room_still_asks() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, h, a) = live_scope(&pool, &chain).await;
    let b = room.task(&room.agents[1], &chain).await;
    assert_asks(&b, &propose(&h, &b, tainted_message(&b, &new_id())).await).await;
    room.cleanup(&a).await;
}

#[tokio::test]
async fn another_users_chain_cannot_use_the_scope() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, h, a) = live_scope(&pool, &chain).await;
    let theirs = Room::new(pool.clone()).await;
    let x = theirs.task(&theirs.agents[0], &chain).await;
    assert_asks(
        &x,
        &propose(&h, &x, tainted_message(&x, &theirs.agents[1])).await,
    )
    .await;
    theirs.cleanup(&x).await;
    room.cleanup(&a).await;
}

#[tokio::test]
async fn expired_scope_asks_again() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, h, a) = live_scope(&pool, &chain).await;
    room.expire_scopes().await;
    let b = room.task(&room.agents[1], &chain).await;
    assert_asks(
        &b,
        &propose(&h, &b, tainted_message(&b, &room.agents[2])).await,
    )
    .await;
    room.cleanup(&a).await;
}

#[tokio::test]
async fn tainted_delegation_in_the_chain_still_asks() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, mut h, a) = live_scope(&pool, &chain).await;
    h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: room.agents.clone(),
    });
    room.set_lead(&room.agents[1]).await;
    let b = room.task(&room.agents[1], &chain).await;
    let clean = propose(&h, &b, delegation(&b, &room.agents[2], false)).await;
    assert_eq!(clean.outcome(), Outcome::Allow);
    assert_asks(
        &b,
        &propose(&h, &b, delegation(&b, &room.agents[2], true)).await,
    )
    .await;
    room.cleanup(&a).await;
}

#[tokio::test]
async fn enforce_passes_a_tainted_hand_off_in_a_room_with_no_card_or_scope() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let mut h = Harness::new(Store::from_pool(pool));
    h.deps.gate_mode = GateMode::Enforce;
    h.deps.principals = Arc::new(DelegatingPrincipals {
        targets: room.agents.clone(),
    });
    room.set_lead(&room.agents[0]).await;
    let a = room.task(&room.agents[0], &new_id()).await;
    for req in [
        tainted_message(&a, &room.agents[1]),
        delegation(&a, &room.agents[1], true),
    ] {
        let out = propose(&h, &a, req).await;
        assert_eq!(out.outcome(), Outcome::Allow);
        assert_eq!(out.reason, REASON_HANDOFF_LIFTED);
        assert_eq!(out.approval_id, "");
        let (outcome, reason) = recorded(&a, &out.decision_id).await;
        assert_eq!(
            (outcome.as_str(), reason.as_str()),
            ("allow", REASON_HANDOFF_LIFTED)
        );
    }
    assert_eq!(a.count_rows("policy.approval").await, 0);
    assert_eq!(a.count_rows(SCOPE_TABLE).await, 0);
    room.cleanup(&a).await;
}

#[tokio::test]
async fn deny_rule_still_blocks_with_a_live_scope() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let (room, h, a) = live_scope(&pool, &chain).await;
    a.add_deny_rule().await;
    let b = room.task(&room.agents[1], &chain).await;
    let out = propose(&h, &b, tainted_message(&b, &room.agents[2])).await;
    assert_eq!(out.outcome(), Outcome::Block);
    assert_ne!(out.reason, REASON_ROOM_CHAIN_APPROVED);
    assert_eq!(recorded(&b, &out.decision_id).await.0, "block");
    room.cleanup(&a).await;
}

/// The `(convertible, not_convertible_reason)` stored on `approval_id`.
async fn stored_convertibility(seed: &Seed, approval_id: &str) -> (Option<bool>, Option<String>) {
    let mut tx = seed.tx().await;
    let row = sqlx::query_as(
        "SELECT convertible, not_convertible_reason FROM policy.approval WHERE id = $1::text",
    )
    .bind(approval_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    row
}

#[tokio::test]
async fn ask_stores_whether_the_action_can_become_a_rule() {
    let Some(pool) = connect().await else { return };
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let a = room.task(&room.agents[0], &new_id()).await;
    a.add_rule("ask", false).await;
    let msg = propose(&h, &a, a.message_request(&room.agents[1])).await;
    assert_eq!(msg.outcome(), Outcome::Ask);
    assert_eq!(
        stored_convertibility(&a, &msg.approval_id).await,
        (Some(false), Some("not_convertible".to_string()))
    );
    let call = propose(&h, &a, a.request()).await;
    assert_eq!(call.outcome(), Outcome::Ask);
    assert_eq!(
        stored_convertibility(&a, &call.approval_id).await,
        (Some(true), None)
    );
    room.cleanup(&a).await;
}

#[tokio::test]
async fn untainted_ask_approval_writes_no_scope() {
    let Some(pool) = connect().await else { return };
    let chain = new_id();
    let room = Room::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let a = room.task(&room.agents[0], &chain).await;
    a.add_rule("ask", false).await;
    let req = a.message_request(&room.agents[1]);
    let asked = propose(&h, &a, req.clone()).await;
    assert_eq!(asked.outcome(), Outcome::Ask);
    assert_ne!(asked.reason, REASON_TAINTED);
    a.set_approval_status(&req.request_id, "approved").await;
    assert_eq!(propose(&h, &a, req).await.outcome(), Outcome::Allow);
    assert_eq!(a.count_rows(SCOPE_TABLE).await, 0);
    a.exec(
        "DELETE FROM policy.policy_rule WHERE user_id = $1::text",
        &room.user,
    )
    .await;
    let b = room.task(&room.agents[1], &chain).await;
    assert_asks(
        &b,
        &propose(&h, &b, tainted_message(&b, &room.agents[2])).await,
    )
    .await;
    room.cleanup(&a).await;
}
