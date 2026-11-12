//! The origin of a proposal on its approval card: stored, listed, display only (DB-gated).
#![allow(clippy::result_large_err)]
mod common;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, AgentApproval, GrantMode, ListAgentApprovalsRequest, Outcome,
};
use policy_guard::api::{list_agent_approvals, propose_action};
use policy_guard::store::Store;

const ONE: &str = r#"[{"host":"a.example","firstSeen":"2026-01-01T00:00:00Z","via":"web__fetch"}]"#;

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    Some((seed, h))
}

async fn propose(h: &Harness, seed: &Seed, origin: Option<&str>) -> ActionOutcome {
    let req = ActionRequest {
        origin_json: origin.map(str::to_string),
        sub_agent_id: None,
        ..seed.request()
    };
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

async fn listed(h: &Harness, seed: &Seed) -> Vec<AgentApproval> {
    h.users.link("sub-owner", &seed.user);
    let req = ListAgentApprovalsRequest {
        agent_id: seed.agent.clone(),
        user_oidc_token: "sub-owner".into(),
        ..Default::default()
    };
    list_agent_approvals(&h.deps, req).await.unwrap().approvals
}

async fn origin_of(h: &Harness, seed: &Seed, origin: Option<&str>) -> Option<String> {
    let out = propose(h, seed, origin).await;
    assert_eq!(out.outcome(), Outcome::Ask);
    let all = listed(h, seed).await;
    let row = all.iter().find(|a| a.id == out.approval_id).unwrap();
    row.origin_json.clone()
}

#[tokio::test]
async fn a_proposals_origin_is_stored_and_listed() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let got = origin_of(&h, &seed, Some(ONE)).await.unwrap();
    let want: serde_json::Value = serde_json::from_str(ONE).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&got).unwrap(),
        want
    );
    seed.cleanup().await;
}

#[tokio::test]
async fn no_origin_is_unknown_and_an_empty_origin_is_empty() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    assert_eq!(origin_of(&h, &seed, None).await, None);
    assert_eq!(
        origin_of(&h, &seed, Some("[]")).await.as_deref(),
        Some("[]")
    );
    seed.cleanup().await;
}

#[tokio::test]
async fn a_malformed_or_oversized_origin_never_changes_the_proposal() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let big = format!("[{}]", vec![&ONE[1..ONE.len() - 1]; 40].join(","));
    assert_eq!(origin_of(&h, &seed, Some("not json")).await, None);
    let kept = origin_of(&h, &seed, Some(&big)).await.unwrap();
    let kept: Vec<serde_json::Value> = serde_json::from_str(&kept).unwrap();
    assert_eq!(kept.len(), 16);
    seed.cleanup().await;
}

#[tokio::test]
async fn the_same_proposal_with_and_without_origin_gets_the_same_decision() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let sibling = seed.sibling().await;
    let with = propose(&h, &seed, Some(ONE)).await;
    let without = propose(&h, &sibling, None).await;
    assert_eq!(
        (with.outcome, &with.stage, &with.reason),
        (without.outcome, &without.stage, &without.reason)
    );
    seed.cleanup().await;
    sibling.cleanup().await;
}
