//! `CheckEgress` and `RaiseEgressApproval` with a gate switch on: the proxy gets an ALLOW with a
//! distinct reason in enforce mode, writing no grant. Also the egress key of a non-web port, which
//! no bare-host row, grant or card reaches and which only a skip-all lifts. Owner of the other answers: `check_egress.rs`.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, CONNECTOR_HOST, TOKEN};
use common::set_control_lock;
use guard_proto::guard::v1::{
    ApprovalScope, CheckEgressRequest, CheckEgressResponse, EgressAllowReason,
    EgressApprovalResult, EgressDecision,
};
use policy_guard::api::check_egress;
use policy_guard::config::GateMode;
use tonic::{Code, Status};

const GIT_HOST: &str = "git.example.com";
const SSH_PORT: u32 = 22;
const OTHER_PORT: u32 = 2222;

fn request(f: &Fixture, agent: &str, host: &str, port: u32) -> CheckEgressRequest {
    CheckEgressRequest {
        user_id: f.seed.user.clone(),
        agent_id: agent.into(),
        host: host.into(),
        port,
    }
}

async fn answer(f: &Fixture, agent: &str) -> CheckEgressResponse {
    answer_on(f, agent, 0).await
}

async fn answer_on(f: &Fixture, agent: &str, port: u32) -> CheckEgressResponse {
    try_answer(f, agent, CONNECTOR_HOST, port).await.unwrap()
}

async fn try_answer(
    f: &Fixture,
    agent: &str,
    host: &str,
    port: u32,
) -> Result<CheckEgressResponse, Status> {
    check_egress(&f.h.deps, request(f, agent, host, port)).await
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
    assert_no_allow(answer_on(&f, &f.seed.agent, SSH_PORT).await);
    f.skip_all_on().await;
    for (agent, port) in [(&f.seed.agent, 0), (&sibling, 80), (&f.seed.agent, 443)] {
        assert_answer(
            answer_on(&f, agent, port).await,
            EgressDecision::Allow,
            EgressAllowReason::SkipAll,
        );
    }
    for (agent, port) in [(&f.seed.agent, SSH_PORT), (&sibling, OTHER_PORT)] {
        assert_answer(
            answer_on(&f, agent, port).await,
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
    assert_no_allow(answer_on(&f, &f.seed.agent, SSH_PORT).await);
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
    assert_answer(
        answer_on(&f, &f.seed.agent, SSH_PORT).await,
        EgressDecision::Allow,
        EgressAllowReason::SkipAll,
    );
    assert_no_allow(answer_on(&f, &sibling, SSH_PORT).await);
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
        assert_no_allow(answer_on(&f, &f.seed.agent, SSH_PORT).await);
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
    assert_no_allow(answer_on(&f, &f.seed.agent, SSH_PORT).await);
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

#[tokio::test]
async fn a_user_held_lock_allows_web_ports_only_as_user_control() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    set_control_lock(&f.seed, "user").await;
    assert_answer(
        answer_on(&f, &f.seed.agent, 443).await,
        EgressDecision::Allow,
        EgressAllowReason::UserControl,
    );
    assert_no_allow(answer_on(&f, &f.seed.agent, SSH_PORT).await);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_bare_host_row_covers_only_web_ports_and_a_port_row_only_its_port() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.allowlist(GIT_HOST).await;
    for port in [0, 80, 443] {
        assert_eq!(
            f.egress_decision_on(GIT_HOST, port).await,
            EgressDecision::Allow
        );
    }
    let ssh = f.egress_decision_on(GIT_HOST, SSH_PORT).await;
    assert_eq!(ssh, EgressDecision::ApprovalRequired);
    f.allowlist(&format!("{GIT_HOST}:{SSH_PORT}")).await;
    let ssh = f.egress_decision_on(GIT_HOST, SSH_PORT).await;
    assert_eq!(ssh, EgressDecision::Allow);
    let other = f.egress_decision_on(GIT_HOST, OTHER_PORT).await;
    assert_eq!(other, EgressDecision::ApprovalRequired);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_port_comes_only_from_its_field_and_must_be_a_tcp_port() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    for (host, port, message) in [
        ("git.example.com:22", SSH_PORT, "host_not_exact"),
        ("git.example.com:22", 0, "host_not_exact"),
        ("[::1]", SSH_PORT, "host_not_exact"),
        (GIT_HOST, 65_536, "port_out_of_range"),
    ] {
        let err = try_answer(&f, &agent, host, port).await.unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (Code::InvalidArgument, message)
        );
    }
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_approved_non_web_card_grants_only_its_port() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let card = f.raise_on(&agent, GIT_HOST, SSH_PORT).await;
    assert_eq!(card.result(), EgressApprovalResult::Raised);
    f.decide(&card.approval_id, true, TOKEN, ApprovalScope::Run)
        .await
        .unwrap();
    assert_eq!(f.grants(&agent, &f.run).await, ["git.example.com:22"]);
    let ssh = f.egress_decision_on(GIT_HOST, SSH_PORT).await;
    assert_eq!(ssh, EgressDecision::Allow);
    for port in [0, 443, OTHER_PORT] {
        let other = f.egress_decision_on(GIT_HOST, port).await;
        assert_eq!(other, EgressDecision::ApprovalRequired, "{port}");
    }
    f.seed.cleanup().await;
}

#[tokio::test]
async fn one_pending_card_per_agent_run_and_key() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let first = f.raise_on(&agent, GIT_HOST, SSH_PORT).await;
    assert_eq!(first.result(), EgressApprovalResult::Raised);
    let again = f.raise_on(&agent, GIT_HOST, SSH_PORT).await;
    assert_eq!(again.result(), EgressApprovalResult::AlreadyPending);
    assert_eq!(again.approval_id, first.approval_id);
    for port in [443, OTHER_PORT] {
        let other = f.raise_on(&agent, GIT_HOST, port).await;
        assert_eq!(other.result(), EgressApprovalResult::Raised, "{port}");
    }
    let web = f.raise_on(&agent, GIT_HOST, 0).await;
    assert_eq!(web.result(), EgressApprovalResult::AlreadyPending);
    assert_eq!(f.pending_cards().await, 3);
    f.seed.cleanup().await;
}
