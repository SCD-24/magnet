//! `CheckEgress` and `RaiseEgressApproval` with a gate switch on: the proxy gets an ALLOW with a
//! distinct reason in enforce mode, writing no grant. Owner of the other answers: `check_egress.rs`.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, CONNECTOR_HOST};
use guard_proto::guard::v1::{
    CheckEgressRequest, CheckEgressResponse, EgressAllowReason, EgressApprovalResult,
    EgressDecision,
};
use policy_guard::api::check_egress;
use policy_guard::config::GateMode;

async fn answer(f: &Fixture, agent: &str) -> CheckEgressResponse {
    let req = CheckEgressRequest {
        user_id: f.seed.user.clone(),
        agent_id: agent.into(),
        host: CONNECTOR_HOST.into(),
    };
    check_egress(&f.h.deps, req).await.unwrap()
}

fn assert_answer(out: CheckEgressResponse, decision: EgressDecision, reason: EgressAllowReason) {
    assert_eq!(out.decision(), decision, "{out:?}");
    assert_eq!(out.reason(), reason, "{out:?}");
}

fn assert_no_allow(out: CheckEgressResponse) {
    assert_answer(
        out,
        EgressDecision::ApprovalRequired,
        EgressAllowReason::Unspecified,
    );
}

#[tokio::test]
async fn skip_all_allows_any_agent_of_the_user_and_writes_no_grant() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    assert_no_allow(answer(&f, &f.seed.agent).await);
    f.skip_all_on().await;
    for agent in [&f.seed.agent, &sibling] {
        assert_answer(
            answer(&f, agent).await,
            EgressDecision::Allow,
            EgressAllowReason::SkipAll,
        );
    }
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    assert_eq!(f.seed.count_rows("policy.destination_allow").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_override_allows_only_its_agent() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    f.override_on().await;
    assert_answer(
        answer(&f, &f.seed.agent).await,
        EgressDecision::Allow,
        EgressAllowReason::AgentOverride,
    );
    assert_no_allow(answer(&f, &sibling).await);
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_agent_skip_all_allows_only_its_agent_as_skip_all() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    f.agent_skip_all_on().await;
    assert_answer(
        answer(&f, &f.seed.agent).await,
        EgressDecision::Allow,
        EgressAllowReason::SkipAll,
    );
    assert_no_allow(answer(&f, &sibling).await);
    let raised = f.raise(&f.seed.agent, CONNECTOR_HOST).await;
    assert_eq!(raised.result(), EgressApprovalResult::Allowed);
    assert_eq!(f.pending_cards().await, 0);
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_and_shadow_ignore_the_switches() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(mut f) = Fixture::new(mode).await else {
            return;
        };
        f.h.deps.gate_mode = GateMode::Enforce;
        f.skip_all_on().await;
        f.override_on().await;
        f.agent_skip_all_on().await;
        f.h.deps.gate_mode = mode;
        assert_no_allow(answer(&f, &f.seed.agent).await);
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn turning_a_switch_off_makes_the_proxy_ask_again() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.skip_all_on().await;
    assert_eq!(
        answer(&f, &f.seed.agent).await.decision(),
        EgressDecision::Allow
    );
    assert!(!f.set_skip_all(common::gate::TOKEN, false).await.unwrap());
    assert_no_allow(answer(&f, &f.seed.agent).await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn raising_a_card_answers_allowed_and_raises_none_while_a_switch_is_on() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    f.override_on().await;
    let raised = f.raise(&agent, CONNECTOR_HOST).await;
    assert_eq!(raised.result(), EgressApprovalResult::Allowed);
    assert_eq!(raised.approval_id, "");
    assert_eq!(f.pending_cards().await, 0);
    f.seed.cleanup().await;
}
