//! The account-status rule of a proposal end to end (DB-gated on `DATABASE_URL`, #1430 E2): while
//! the task's owner is `erasure_pending`, every action, single or batch, is a BLOCK at
//! `hard_rules` (`account_erasure_pending`) and nothing is dispatched; every other status is
//! decided as before; a registry that cannot be read fails the proposal.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionRequest, Outcome};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::store::Store;
use tonic::Code;

const REASON: &str = "account_erasure_pending";

/// An outcome, stage and reason.
type Verdict = (Outcome, String, String);

/// A harness and a seeded task whose owner has `status`.
async fn setup(status: &str) -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.users.link_with_status("subject", &seed.user, status);
    Some((h, seed))
}

/// The verdict of `req` on the single path.
async fn verdict(h: &Harness, req: ActionRequest) -> Verdict {
    let caller = req.agent_id.clone();
    let out = propose_action(&h.deps, &caller, req).await.unwrap();
    (out.outcome(), out.stage, out.reason)
}

fn refused() -> Verdict {
    (Outcome::Block, "hard_rules".into(), REASON.into())
}

#[tokio::test]
async fn an_erasure_pending_owner_is_blocked_and_nothing_is_dispatched() {
    let Some((h, seed)) = setup("erasure_pending").await else {
        return;
    };
    assert_eq!(verdict(&h, seed.request()).await, refused());
    assert_eq!(verdict(&h, seed.computer_request()).await, refused());
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn every_other_status_is_decided_as_before() {
    for status in ["approved", "pending", "rejected", "suspended"] {
        let Some((h, seed)) = setup(status).await else {
            return;
        };
        let (outcome, _, reason) = verdict(&h, seed.request()).await;
        assert_eq!(outcome, Outcome::Allow, "{status}");
        assert_ne!(reason, REASON, "{status}");
        assert_eq!(h.dispatches(), 1, "{status}");
        seed.cleanup().await;
    }
}

#[tokio::test]
async fn the_block_is_recorded_as_a_decision_and_a_cancel_lifts_it() {
    let Some((h, seed)) = setup("erasure_pending").await else {
        return;
    };
    let before = seed.count_rows("policy.policy_decision").await;
    assert_eq!(verdict(&h, seed.request()).await, refused());
    assert_eq!(seed.count_rows("policy.policy_decision").await, before + 1);
    // The erasure request is cancelled: the registry answers `approved` again.
    h.users.link_with_status("subject", &seed.user, "approved");
    assert_eq!(verdict(&h, seed.request()).await.0, Outcome::Allow);
    seed.cleanup().await;
}

#[tokio::test]
async fn an_allow_given_before_the_request_is_not_replayed_after_it() {
    let Some((h, seed)) = setup("approved").await else {
        return;
    };
    let req = seed.request();
    assert_eq!(verdict(&h, req.clone()).await.0, Outcome::Allow);
    h.users
        .link_with_status("subject", &seed.user, "erasure_pending");
    assert_eq!(verdict(&h, req).await, refused());
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn an_unreadable_status_fails_the_proposal_and_never_means_approved() {
    let Some((h, seed)) = setup("erasure_pending").await else {
        return;
    };
    h.users.down.store(true, SeqCst);
    let caller = seed.agent.clone();
    let err = propose_action(&h.deps, &caller, seed.request())
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_batch_blocks_every_action_with_one_status_read() {
    let Some((h, seed)) = setup("erasure_pending").await else {
        return;
    };
    let actions = vec![seed.request(), seed.computer_request(), seed.request()];
    let out = propose_actions(&h.deps, &seed.agent, ActionBatch { actions })
        .await
        .unwrap();
    assert_eq!(out.results.len(), 3);
    for r in &out.results {
        let Some(Item::Outcome(o)) = r.result.as_ref() else {
            panic!("expected an outcome: {r:?}");
        };
        assert_eq!(
            (o.outcome(), o.stage.as_str(), o.reason.as_str()),
            (Outcome::Block, "hard_rules", REASON)
        );
    }
    assert_eq!(h.users.status_calls.load(SeqCst), 1);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_batch_with_an_unreadable_status_fails_whole() {
    let Some((h, seed)) = setup("approved").await else {
        return;
    };
    h.users.down.store(true, SeqCst);
    let actions = vec![seed.request(), seed.request()];
    let err = propose_actions(&h.deps, &seed.agent, ActionBatch { actions })
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}
