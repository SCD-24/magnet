//! `DecideApproval` scope and `RaiseEgressApproval`: run grants written by a decision, and the
//! approval card the egress proxy raises for a refused host.
#![allow(clippy::result_large_err)]
mod common;

use common::gate::*;
use common::{lazy_store, new_id, Harness};
use guard_proto::guard::v1::{
    AgentApproval, ApprovalScope, ConvertApprovalToRuleRequest, DecideApprovalRequest,
    EgressApprovalResult, GrantMode, ListAgentApprovalsRequest,
};
use policy_guard::api::{convert_approval_to_rule, decide_approval, list_agent_approvals};
use policy_guard::config::GateMode;
use tonic::Code;

#[tokio::test]
async fn an_unset_scope_means_once() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let req = f.fetch();
    let asked = f.propose(req.clone()).await;
    assert_gate_ask(&asked);
    f.decide(&asked.approval_id, true, TOKEN, ApprovalScope::Unspecified)
        .await
        .unwrap();
    assert_eq!(f.grants(&f.seed.agent, &f.run).await.len(), 0);
    assert_allow(&f.propose(req).await);
    assert_gate_ask(&f.propose(f.fetch()).await);
}

#[tokio::test]
async fn run_scope_writes_one_grant_for_this_agent_and_host_and_later_calls_pass() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let req = f.fetch();
    let asked = f.propose(req.clone()).await;
    for _ in 0..2 {
        f.decide(&asked.approval_id, true, TOKEN, ApprovalScope::Run)
            .await
            .unwrap();
    }
    assert_eq!(f.grants(&f.seed.agent, &f.run).await, [FETCH_HOST]);
    assert_allow(&f.propose(req).await);
    assert_allow(&f.propose(f.fetch()).await);
    let sibling = f.seed.sibling().await;
    set_task_run(&sibling, &sibling.task, &f.run, "running").await;
    assert_gate_ask(&f.propose(fetch_of(&sibling)).await);
}

#[tokio::test]
async fn run_scope_is_refused_outside_enforce() {
    let Some(mut f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let asked = f.propose(f.fetch()).await;
    for mode in [GateMode::Off, GateMode::Shadow] {
        f.h.deps.gate_mode = mode;
        let err = f
            .decide(&asked.approval_id, true, TOKEN, ApprovalScope::Run)
            .await
            .unwrap_err();
        assert_eq!(err.message(), "run_scope_not_enforcing");
    }
    assert_eq!(f.grants(&f.seed.agent, &f.run).await.len(), 0);
}

#[tokio::test]
async fn a_denial_with_run_scope_writes_no_grant() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let denied = f.propose(f.fetch()).await;
    f.decide(&denied.approval_id, false, TOKEN, ApprovalScope::Run)
        .await
        .unwrap();
    assert_eq!(f.grants(&f.seed.agent, &f.run).await.len(), 0);
}

#[tokio::test]
async fn run_scope_is_refused_for_a_task_without_a_run() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    f.seed
        .exec(
            "UPDATE runtime.task SET run_id = NULL WHERE id = $1::text",
            &f.seed.task,
        )
        .await;
    let asked = f.propose(f.fetch()).await;
    let err = f
        .decide(&asked.approval_id, true, TOKEN, ApprovalScope::Run)
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "run_scope_needs_run")
    );
}

#[tokio::test]
async fn run_scope_is_refused_for_an_action_without_a_host() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    f.seed.add_rule("ask", false).await;
    let grants = &f.h.principals.extra_grants;
    grants
        .lock()
        .unwrap()
        .push(("files".into(), GrantMode::Allow));
    let asked = f.propose(files_read(&f.seed)).await;
    assert_eq!(asked.reason, "rule_ask");
    let err = f
        .decide(&asked.approval_id, true, TOKEN, ApprovalScope::Run)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "run_scope_needs_host");
}

#[tokio::test]
async fn one_pending_card_per_agent_run_and_host() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let first = f.raise(&agent, "Proxy.Example.com.").await;
    assert_eq!(first.result, EgressApprovalResult::Raised as i32);
    let again = f.raise(&agent, "proxy.example.com").await;
    assert_eq!(again.result, EgressApprovalResult::AlreadyPending as i32);
    assert_eq!(again.approval_id, first.approval_id);
    let other_host = f.raise(&agent, "other.example.com").await;
    assert_eq!(other_host.result, EgressApprovalResult::Raised as i32);
    set_task_run(&f.seed, &f.seed.task, &new_id(), "running").await;
    let other_run = f.raise(&agent, "proxy.example.com").await;
    assert_eq!(other_run.result, EgressApprovalResult::Raised as i32);
    assert_eq!(f.pending_cards().await, 3);
}

#[tokio::test]
async fn a_run_decision_on_a_card_lets_the_proxy_through_and_ends_the_cards() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let card = f.raise(&agent, "proxy.example.com").await;
    f.decide(&card.approval_id, true, TOKEN, ApprovalScope::Run)
        .await
        .unwrap();
    assert_eq!(f.grants(&agent, &f.run).await, ["proxy.example.com"]);
    let after = f.raise(&agent, "proxy.example.com").await;
    assert_eq!(after.result, EgressApprovalResult::Allowed as i32);
    assert_eq!(after.approval_id, "");
}

#[tokio::test]
async fn concurrent_refusals_raise_one_card() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let (a, b, c) = tokio::join!(
        f.raise(&agent, FETCH_HOST),
        f.raise(&agent, FETCH_HOST),
        f.raise(&agent, FETCH_HOST)
    );
    assert_eq!(a.approval_id, b.approval_id);
    assert_eq!(b.approval_id, c.approval_id);
    assert_eq!(f.pending_cards().await, 1);
}

#[tokio::test]
async fn no_card_when_the_agent_has_no_unfinished_run() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let agent = f.seed.agent.clone();
    set_task_run(&f.seed, &f.seed.task, &f.run, "done").await;
    let none = f.raise(&agent, FETCH_HOST).await;
    assert_eq!(none.result, EgressApprovalResult::NoRun as i32);
    assert_eq!(none.approval_id, "");
    assert_eq!(f.pending_cards().await, 0);
}

#[tokio::test]
async fn the_open_run_is_the_agents_most_recent_and_never_another_tenants() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let (store, agent) = (&f.h.deps.store, &f.seed.agent);
    let found = store.open_run(&f.seed.user, agent).await.unwrap();
    assert_eq!(found, Some((f.seed.task.clone(), f.run.clone())));
    assert_eq!(store.open_run(&new_id(), agent).await.unwrap(), None);
    let newer_run = new_id();
    let newer = f.task_in_run(&newer_run).await;
    let found = store.open_run(&f.seed.user, agent).await.unwrap();
    assert_eq!(found, Some((newer, newer_run)));
}

#[tokio::test]
async fn no_card_outside_enforce() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        let out = f.raise(&f.seed.agent, FETCH_HOST).await;
        assert_eq!(out.result, EgressApprovalResult::NotEnforcing as i32);
        assert_eq!(f.pending_cards().await, 0);
    }
}

#[tokio::test]
async fn a_card_is_listed_with_its_host_and_as_not_convertible() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let card = f.raise(&f.seed.agent, FETCH_HOST).await;
    let req = ListAgentApprovalsRequest {
        agent_id: f.seed.agent.clone(),
        user_oidc_token: TOKEN.into(),
        ..Default::default()
    };
    let listed = list_agent_approvals(&f.h.deps, req)
        .await
        .unwrap()
        .approvals;
    let row = listed.iter().find(|a| a.id == card.approval_id).unwrap();
    assert_eq!(row.tool_ref, "magnet.egress");
    assert_eq!(row.destination, format!("egress:{FETCH_HOST}"));
    assert!(!row.convertible);
    assert_eq!(
        row.origin_json, None,
        "a proxy-raised card has no recorded origin"
    );
}

#[tokio::test]
async fn an_approved_card_cannot_become_a_rule() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let card = f.raise(&f.seed.agent, FETCH_HOST).await;
    f.decide(&card.approval_id, true, TOKEN, ApprovalScope::Once)
        .await
        .unwrap();
    let req = ConvertApprovalToRuleRequest {
        approval_id: card.approval_id.clone(),
        user_oidc_token: TOKEN.into(),
    };
    let err = convert_approval_to_rule(&f.h.deps, req).await.unwrap_err();
    assert_eq!(err.message(), "not_convertible");
}

#[tokio::test]
async fn an_unknown_scope_is_refused_before_any_decision() {
    let h = Harness::new(lazy_store());
    let req = DecideApprovalRequest {
        approval_id: new_id(),
        approve: true,
        action_hash: "aa".into(),
        user_oidc_token: TOKEN.into(),
        scope: 99,
    };
    let err = decide_approval(&h.deps, req).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::InvalidArgument, "unknown_scope")
    );
}

async fn listed_for(f: &Fixture) -> Vec<AgentApproval> {
    let req = ListAgentApprovalsRequest {
        agent_id: f.seed.agent.clone(),
        user_oidc_token: TOKEN.into(),
        ..Default::default()
    };
    list_agent_approvals(&f.h.deps, req)
        .await
        .unwrap()
        .approvals
}

async fn marked(f: &Fixture, approval_id: &str) -> bool {
    let all = listed_for(f).await;
    all.iter()
        .find(|a| a.id == approval_id)
        .unwrap()
        .destination_gate
}

/// A rule ask on a `files` read: an approval the gate did not ask for.
async fn rule_ask(f: &Fixture) -> String {
    f.seed.add_rule("ask", false).await;
    let grants = &f.h.principals.extra_grants;
    grants
        .lock()
        .unwrap()
        .push(("files".into(), GrantMode::Allow));
    let asked = f.propose(files_read(&f.seed)).await;
    assert_eq!(asked.reason, "rule_ask");
    asked.approval_id
}

#[tokio::test]
async fn a_gate_ask_and_a_proxy_raised_card_are_marked_and_listed_as_marked() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let asked = f.propose(f.fetch()).await;
    assert_gate_ask(&asked);
    let card = f.raise(&f.seed.agent, "proxy.example.com").await;
    assert_eq!(card.result, EgressApprovalResult::Raised as i32);
    assert!(marked(&f, &asked.approval_id).await);
    assert!(marked(&f, &card.approval_id).await);
}

#[tokio::test]
async fn a_non_gate_ask_is_unmarked_in_enforce() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    let id = rule_ask(&f).await;
    assert!(!marked(&f, &id).await);
}

#[tokio::test]
async fn off_and_shadow_mark_nothing() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        f.read_tools();
        assert_allow(&f.propose(f.fetch()).await);
        rule_ask(&f).await;
        let all = listed_for(&f).await;
        assert!(!all.is_empty(), "{mode:?}");
        assert!(all.iter().all(|a| !a.destination_gate), "{mode:?}");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn a_row_inserted_without_the_column_reads_unmarked() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let id = new_id();
    let mut tx = f.seed.tx().await;
    sqlx::query(
        "INSERT INTO policy.approval (id, task_id, agent_id, action, status, expires_at, \
         user_id, action_hash, risk_class) VALUES ($1::text, $2::text, $3::text, '{}'::jsonb, \
         'pending', now() + interval '1 hour', $4::text, '\\x0a0b', 'write_reversible')",
    )
    .bind(&id)
    .bind(&f.seed.task)
    .bind(&f.seed.agent)
    .bind(&f.seed.user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(!marked(&f, &id).await);
}
