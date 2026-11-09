//! `RaiseEgressApproval` with a gate switch on: the switches lift the gate for the web ports only,
//! so a raise for any other port still raises a card, and an allowlist row for that port answers
//! Allowed with none. Owner of the switch-free raise answers: `gate_switch_egress.rs`.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, CONNECTOR_HOST};
use guard_proto::guard::v1::EgressApprovalResult;
use policy_guard::config::GateMode;

const SSH_PORT: u32 = 22;

#[tokio::test]
async fn skip_all_lifts_the_gate_for_web_ports_only() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    f.skip_all_on().await;
    let web = f.raise_on(&agent, CONNECTOR_HOST, 443).await;
    assert_eq!(web.result(), EgressApprovalResult::Allowed);
    assert_eq!(web.approval_id, "");
    let ssh = f.raise_on(&agent, CONNECTOR_HOST, SSH_PORT).await;
    assert_eq!(ssh.result(), EgressApprovalResult::Raised);
    assert_ne!(ssh.approval_id, "");
    assert_eq!(f.pending_cards().await, 1);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn agent_override_lifts_the_gate_for_web_ports_only() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    f.override_on().await;
    let web = f.raise_on(&agent, CONNECTOR_HOST, 443).await;
    assert_eq!(web.result(), EgressApprovalResult::Allowed);
    assert_eq!(web.approval_id, "");
    let ssh = f.raise_on(&agent, CONNECTOR_HOST, SSH_PORT).await;
    assert_eq!(ssh.result(), EgressApprovalResult::Raised);
    assert_ne!(ssh.approval_id, "");
    assert_eq!(f.pending_cards().await, 1);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_allowlist_row_for_the_port_answers_allowed_with_no_card() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    f.allowlist(&format!("{CONNECTOR_HOST}:{SSH_PORT}")).await;
    let ssh = f.raise_on(&agent, CONNECTOR_HOST, SSH_PORT).await;
    assert_eq!(ssh.result(), EgressApprovalResult::Allowed);
    assert_eq!(ssh.approval_id, "");
    assert_eq!(f.pending_cards().await, 0);
    f.seed.cleanup().await;
}
