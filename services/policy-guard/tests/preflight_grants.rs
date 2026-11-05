//! `GrantRunDestinations`: the pre-flight's run grants. One agent, one run, exact hosts, enforce
//! only, and a grant never carries a high-risk action past its approval and step-up.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::gate::{set_task_run, Fixture, CONNECTOR_HOST};
use common::new_id;
use guard_proto::guard::v1::Outcome;
use policy_guard::config::GateMode;
use tonic::{Code, Status};

fn assert_status(err: &Status, code: Code, message: &str) {
    assert_eq!((err.code(), err.message()), (code, message));
}

#[tokio::test]
async fn a_grant_reaches_one_agent_and_one_run() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let sibling = f.seed.sibling().await.agent;
    let out = f
        .preflight(&f.seed.task, &["API.Example.com."])
        .await
        .unwrap();
    assert_eq!(out.agent_id, f.seed.agent);
    assert_eq!(out.run_id, f.run);
    assert_eq!(out.hosts, [CONNECTOR_HOST]);
    assert_eq!(f.grants(&f.seed.agent, &f.run).await, [CONNECTOR_HOST]);
    assert_eq!(f.grants(&sibling, &f.run).await.len(), 0);
    assert_eq!(f.grants(&f.seed.agent, &new_id()).await.len(), 0);
    let events = f.events_of("policy.run_granted").await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0.as_deref(), Some(f.seed.agent.as_str()));
    assert_eq!(events[0].1.as_deref(), Some(f.seed.task.as_str()));
    assert_eq!(events[0].2["host"], CONNECTOR_HOST);
    assert_eq!(events[0].2["source"], "preflight");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_action_that_asked_goes_through_once_granted() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let asked = f.propose(f.seed.request()).await;
    assert_eq!(asked.outcome(), Outcome::Ask, "{asked:?}");
    f.preflight(&f.seed.task, &[CONNECTOR_HOST]).await.unwrap();
    let mut again = f.seed.request();
    again.request_id = new_id();
    assert_eq!(f.propose(again).await.outcome(), Outcome::Allow);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_high_risk_action_still_asks_and_needs_its_step_up() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.h.risk.irreversible.store(true, Ordering::SeqCst);
    f.preflight(&f.seed.task, &[CONNECTOR_HOST]).await.unwrap();
    let asked = f.propose(f.seed.request()).await;
    assert_eq!(asked.outcome(), Outcome::Ask, "{asked:?}");
    let err = f
        .decide(
            &asked.approval_id,
            true,
            common::gate::TOKEN,
            guard_proto::guard::v1::ApprovalScope::Once,
        )
        .await
        .unwrap_err();
    assert_eq!(err.message(), "step_up_required");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_and_shadow_refuse_and_write_nothing() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        let err = f
            .preflight(&f.seed.task, &[CONNECTOR_HOST])
            .await
            .unwrap_err();
        assert_status(&err, Code::FailedPrecondition, "run_scope_not_enforcing");
        assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn a_wildcard_refuses_the_whole_request() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let err = f
        .preflight(&f.seed.task, &[CONNECTOR_HOST, "*.amazonaws.com"])
        .await
        .unwrap_err();
    assert_status(&err, Code::InvalidArgument, "host_not_exact");
    let err = f.preflight(&f.seed.task, &[]).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "hosts_invalid");
    let many: Vec<String> = (0..201).map(|i| format!("h{i}.example.com")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    let err = f.preflight(&f.seed.task, &many).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "hosts_invalid");
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn another_users_task_and_a_bad_id_are_refused() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let Some(other) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let err = other
        .preflight(&f.seed.task, &[CONNECTOR_HOST])
        .await
        .unwrap_err();
    assert_status(&err, Code::NotFound, "task_not_found");
    let err = f.preflight(&new_id(), &[CONNECTOR_HOST]).await.unwrap_err();
    assert_status(&err, Code::NotFound, "task_not_found");
    let err = f.preflight("x", &[CONNECTOR_HOST]).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "task_id_must_be_ulid");
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    f.seed.cleanup().await;
    other.seed.cleanup().await;
}

#[tokio::test]
async fn a_finished_run_gets_no_grant() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    set_task_run(&f.seed, &f.seed.task, &f.run, "done").await;
    let err = f
        .preflight(&f.seed.task, &[CONNECTOR_HOST])
        .await
        .unwrap_err();
    assert_status(&err, Code::FailedPrecondition, "run_ended");
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    f.seed.cleanup().await;
}
