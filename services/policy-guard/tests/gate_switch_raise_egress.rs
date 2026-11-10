//! `RaiseEgressApproval` with a gate switch on: a skip-all, the user's or the agent's, lifts the gate
//! for every port; the agent's override lifts it for the web ports only, so an override raise for
//! any other port still raises a card. An allowlist row for a port answers Allowed with none. Off and
//! shadow raise nothing. Owner of the switch-free raise answers: `gate_switch_egress.rs`.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, CONNECTOR_HOST, TOKEN};
use guard_proto::guard::v1::EgressApprovalResult;
use policy_guard::config::GateMode;

const SSH_PORT: u32 = 22;
const OTHER_PORT: u32 = 2222;

#[tokio::test]
async fn either_skip_all_lifts_the_gate_for_every_port_and_records_nothing() {
    for agent_only in [false, true] {
        let Some(f) = Fixture::new(GateMode::Enforce).await else {
            return;
        };
        let agent = f.seed.agent.clone();
        let ssh = f.raise_on(&agent, CONNECTOR_HOST, SSH_PORT).await;
        assert_eq!(ssh.result(), EgressApprovalResult::Raised);
        assert_eq!(f.pending_cards().await, 1);
        let before = f.seed.count_rows("policy.approval").await;
        if agent_only {
            f.agent_skip_all_on().await;
        } else {
            f.skip_all_on().await;
        }
        for port in [443, SSH_PORT, OTHER_PORT] {
            let out = f.raise_on(&agent, CONNECTOR_HOST, port).await;
            assert_eq!(out.result(), EgressApprovalResult::Allowed, "{port}");
            assert_eq!(out.approval_id, "", "{port}");
        }
        assert_eq!(f.seed.count_rows("policy.approval").await, before);
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn the_account_skip_all_off_raises_again_and_the_agent_skip_all_spares_a_sibling() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    f.skip_all_on().await;
    let on = f.raise_on(&f.seed.agent, CONNECTOR_HOST, SSH_PORT).await;
    assert_eq!(on.result(), EgressApprovalResult::Allowed);
    assert!(!f.set_skip_all(TOKEN, false).await.unwrap());
    let off = f.raise_on(&f.seed.agent, CONNECTOR_HOST, SSH_PORT).await;
    assert_eq!(off.result(), EgressApprovalResult::Raised);
    assert_eq!(f.pending_cards().await, 1);
    f.agent_skip_all_on().await;
    let other = f.raise_on(&sibling, CONNECTOR_HOST, OTHER_PORT).await;
    assert_ne!(other.result(), EgressApprovalResult::Allowed);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_and_shadow_raise_nothing_for_a_non_web_port_under_any_switch() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(mut f) = Fixture::new(mode).await else {
            return;
        };
        f.h.deps.gate_mode = GateMode::Enforce;
        f.skip_all_on().await;
        f.override_on().await;
        f.agent_skip_all_on().await;
        f.h.deps.gate_mode = mode;
        let agent = f.seed.agent.clone();
        let ssh = f.raise_on(&agent, CONNECTOR_HOST, SSH_PORT).await;
        assert_eq!(ssh.result(), EgressApprovalResult::NotEnforcing);
        assert_eq!(f.seed.count_rows("policy.approval").await, 0);
        f.seed.cleanup().await;
    }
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
