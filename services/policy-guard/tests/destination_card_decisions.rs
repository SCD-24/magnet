//! What a decision on a proxy-raised card does: any approve writes a run grant, a denial holds for
//! the rest of the run, and a run nobody attends gets no card (DB-gated on `DATABASE_URL`).
#![allow(clippy::result_large_err)]
mod common;

use common::gate::*;
use common::new_id;
use guard_proto::guard::v1::{ApprovalScope, DecideChannelApprovalRequest, EgressApprovalResult};
use policy_guard::api::{decide_channel_approval, AttemptLimiter};
use policy_guard::config::GateMode;

const HOST: &str = "proxy.example.com";

async fn enforce() -> Option<Fixture> {
    Fixture::new(GateMode::Enforce).await
}

async fn raised_card(f: &Fixture) -> String {
    let card = f.raise(&f.seed.agent, HOST).await;
    assert_eq!(card.result(), EgressApprovalResult::Raised);
    card.approval_id
}

async fn channel_decide(f: &Fixture, id: &str, approve: bool) -> Result<(), tonic::Status> {
    let mut tx = f.seed.tx().await;
    let (code,): (String,) =
        sqlx::query_as("SELECT channel_code FROM policy.approval WHERE id = $1::text")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    let req = DecideChannelApprovalRequest {
        user_id: f.seed.user.clone(),
        channel_kind: "slack".into(),
        approval_code: code,
        approve,
        approval_id: None,
        action_hash: None,
    };
    let limiter = AttemptLimiter::default();
    let decided = decide_channel_approval(&f.h.deps, &limiter, req).await;
    decided.map(|_| ())
}

async fn set_card(f: &Fixture, id: &str, set: &str) {
    let sql = format!("UPDATE policy.approval SET {set} WHERE id = $1::text");
    f.seed.exec(sqlx::AssertSqlSafe(sql), id).await;
}

/// The retry the proxy makes after an approval: the check passes and no new card appears.
async fn assert_retry_passes(f: &Fixture) {
    assert!(f.egress_allowed(HOST).await);
    let again = f.raise(&f.seed.agent, HOST).await;
    assert_eq!(again.result(), EgressApprovalResult::Allowed);
    assert_eq!(f.pending_cards().await, 0);
    assert_eq!(f.grants(&f.seed.agent, &f.run).await, [HOST]);
}

#[tokio::test]
async fn approving_a_card_with_any_scope_writes_one_grant_and_the_retry_passes() {
    for scope in [
        ApprovalScope::Unspecified,
        ApprovalScope::Once,
        ApprovalScope::Run,
    ] {
        let Some(f) = enforce().await else {
            return;
        };
        let id = raised_card(&f).await;
        f.decide(&id, true, TOKEN, scope).await.unwrap();
        assert_retry_passes(&f).await;
        f.decide(&id, true, TOKEN, scope).await.unwrap();
        assert_eq!(f.grants(&f.seed.agent, &f.run).await, [HOST], "{scope:?}");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn a_channel_approve_of_a_card_writes_one_grant_and_says_its_channel() {
    let Some(f) = enforce().await else {
        return;
    };
    let id = raised_card(&f).await;
    channel_decide(&f, &id, true).await.unwrap();
    assert_retry_passes(&f).await;
    let mut tx = f.seed.tx().await;
    let (via,): (String,) = sqlx::query_as(
        "SELECT payload->>'via' FROM event_log.event \
         WHERE type = 'approval.decided' AND payload->>'approval_id' = $1",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(via, "slack");
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 1);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn the_grant_goes_to_the_run_the_card_names() {
    let Some(f) = enforce().await else {
        return;
    };
    let id = raised_card(&f).await;
    let later_run = new_id();
    set_task_run(&f.seed, &f.seed.task, &later_run, "running").await;
    f.decide(&id, true, TOKEN, ApprovalScope::Once)
        .await
        .unwrap();
    assert_eq!(f.grants(&f.seed.agent, &f.run).await, [HOST]);
    assert_eq!(f.grants(&f.seed.agent, &later_run).await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_tool_calls_approve_once_writes_no_grant_from_any_channel() {
    let Some(f) = enforce().await else {
        return;
    };
    f.read_tools();
    let web = f.propose(f.fetch()).await;
    f.decide(&web.approval_id, true, TOKEN, ApprovalScope::Once)
        .await
        .unwrap();
    let mut other = f.fetch();
    other.destination = "https://other.example.com/page".into();
    other.arguments = br#"{"url":"https://other.example.com/page"}"#.to_vec();
    let chat = f.propose(other).await;
    channel_decide(&f, &chat.approval_id, true).await.unwrap();
    assert_eq!(f.grants(&f.seed.agent, &f.run).await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_card_left_over_from_enforce_is_decided_as_before_and_gets_no_grant() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(mut f) = enforce().await else {
            return;
        };
        let once = raised_card(&f).await;
        let chat = f.raise(&f.seed.agent, "chat.example.com").await.approval_id;
        let run = f.raise(&f.seed.agent, "run.example.com").await.approval_id;
        f.h.deps.gate_mode = mode;
        f.decide(&once, true, TOKEN, ApprovalScope::Once)
            .await
            .unwrap();
        channel_decide(&f, &chat, true).await.unwrap();
        let refused = f.decide(&run, true, TOKEN, ApprovalScope::Run).await;
        assert_eq!(refused.unwrap_err().message(), "run_scope_not_enforcing");
        assert_eq!(f.seed.count_rows("policy.run_grant").await, 0, "{mode:?}");
        f.seed.cleanup().await;
    }
}

#[tokio::test]
async fn a_high_risk_card_is_refused_a_grant_and_stays_pending() {
    let Some(f) = enforce().await else {
        return;
    };
    let id = raised_card(&f).await;
    set_card(&f, &id, "risk_class = 'spend'").await;
    let err = f
        .decide(&id, true, TOKEN, ApprovalScope::Once)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "run_scope_high_risk");
    assert_eq!(f.pending_cards().await, 1);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_denied_host_raises_no_new_card_for_the_rest_of_the_run_and_asks_again_in_the_next() {
    let Some(f) = enforce().await else {
        return;
    };
    let agent = f.seed.agent.clone();
    let web = raised_card(&f).await;
    f.decide(&web, false, TOKEN, ApprovalScope::Unspecified)
        .await
        .unwrap();
    for _ in 0..2 {
        let denied = f.raise(&agent, HOST).await;
        assert_eq!(denied.result(), EgressApprovalResult::Denied);
        assert_eq!(denied.approval_id, "");
    }
    assert_eq!(f.pending_cards().await, 0);
    assert_eq!(f.seed.count_rows("policy.run_grant").await, 0);
    set_task_run(&f.seed, &f.seed.task, &new_id(), "running").await;
    let next_run = f.raise(&agent, HOST).await;
    assert_eq!(next_run.result(), EgressApprovalResult::Raised);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_denial_reaches_no_other_host_and_no_other_agent() {
    let Some(f) = enforce().await else {
        return;
    };
    let id = raised_card(&f).await;
    f.decide(&id, false, TOKEN, ApprovalScope::Once)
        .await
        .unwrap();
    let other_host = f.raise(&f.seed.agent, "other.example.com").await;
    assert_eq!(other_host.result(), EgressApprovalResult::Raised);
    let sibling = f.seed.sibling().await;
    set_task_run(&sibling, &sibling.task, &f.run, "running").await;
    let other_agent = f.raise(&sibling.agent, HOST).await;
    assert_eq!(other_agent.result(), EgressApprovalResult::Raised);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_channel_denial_counts_too() {
    let Some(f) = enforce().await else {
        return;
    };
    let id = raised_card(&f).await;
    channel_decide(&f, &id, false).await.unwrap();
    let denied = f.raise(&f.seed.agent, HOST).await;
    assert_eq!(denied.result(), EgressApprovalResult::Denied);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_expired_card_does_not_count_as_denied() {
    let Some(f) = enforce().await else {
        return;
    };
    let past_its_deadline = raised_card(&f).await;
    set_card(
        &f,
        &past_its_deadline,
        "expires_at = now() - interval '1 hour'",
    )
    .await;
    let marked_expired = raised_card(&f).await;
    set_card(&f, &marked_expired, "status = 'expired'").await;
    raised_card(&f).await;
    f.seed.cleanup().await;
}

/// A fixture whose user denied the card for `HOST`.
async fn denied() -> Option<Fixture> {
    let f = enforce().await?;
    let id = raised_card(&f).await;
    f.decide(&id, false, TOKEN, ApprovalScope::Unspecified)
        .await
        .unwrap();
    assert!(!f.egress_allowed(HOST).await);
    Some(f)
}

async fn assert_host_allowed(f: &Fixture) {
    assert!(f.egress_allowed(HOST).await);
    let raised = f.raise(&f.seed.agent, HOST).await;
    assert_eq!(raised.result(), EgressApprovalResult::Allowed);
}

#[tokio::test]
async fn a_later_grant_beats_a_denial() {
    let Some(f) = denied().await else {
        return;
    };
    f.grant(&f.seed.agent, &f.run, HOST, TTL_SECS).await;
    assert_host_allowed(&f).await;
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_later_allowlist_entry_beats_a_denial() {
    let Some(f) = denied().await else {
        return;
    };
    f.allowlist(HOST).await;
    assert_host_allowed(&f).await;
    f.seed.cleanup().await;
}

async fn on_a_routine(f: &Fixture) {
    let sql = format!(
        "UPDATE runtime.task SET routine_id = '{}' WHERE id = $1::text",
        new_id()
    );
    f.seed.exec(sqlx::AssertSqlSafe(sql), &f.seed.task).await;
}

#[tokio::test]
async fn a_run_nobody_attends_gets_no_card_and_the_refusal_event() {
    let Some(f) = enforce().await else {
        return;
    };
    on_a_routine(&f).await;
    let out = f.raise(&f.seed.agent, HOST).await;
    assert_eq!(out.result(), EgressApprovalResult::Unattended);
    assert_eq!(out.approval_id, "");
    assert_eq!(f.pending_cards().await, 0);
    assert_eq!(f.refused_host_event().await, HOST);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn repeated_refusals_in_a_run_nobody_attends_append_one_event_per_host() {
    let Some(f) = enforce().await else {
        return;
    };
    on_a_routine(&f).await;
    for _ in 0..3 {
        let out = f.raise(&f.seed.agent, HOST).await;
        assert_eq!(out.result(), EgressApprovalResult::Unattended);
    }
    assert_eq!(f.switch_events("policy.destination_refused").await.len(), 1);
    let out = f.raise(&f.seed.agent, "other.example").await;
    assert_eq!(out.result(), EgressApprovalResult::Unattended);
    assert_eq!(f.switch_events("policy.destination_refused").await.len(), 2);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn concurrent_refusals_in_a_run_nobody_attends_append_one_event() {
    let Some(f) = enforce().await else {
        return;
    };
    on_a_routine(&f).await;
    let agent = f.seed.agent.as_str();
    let (a, b, c) = tokio::join!(
        f.raise(agent, HOST),
        f.raise(agent, HOST),
        f.raise(agent, HOST)
    );
    for out in [a, b, c] {
        assert_eq!(out.result(), EgressApprovalResult::Unattended);
    }
    assert_eq!(f.switch_events("policy.destination_refused").await.len(), 1);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_allowed_host_in_a_run_nobody_attends_notes_no_refusal() {
    let Some(f) = enforce().await else {
        return;
    };
    on_a_routine(&f).await;
    f.allowlist(HOST).await;
    let out = f.raise(&f.seed.agent, HOST).await;
    assert_eq!(out.result(), EgressApprovalResult::Allowed);
    assert_eq!(f.switch_events("policy.destination_refused").await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_attended_run_notes_no_refusal() {
    let Some(f) = enforce().await else {
        return;
    };
    raised_card(&f).await;
    assert_eq!(f.switch_events("policy.destination_refused").await.len(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn outside_enforce_a_routine_still_answers_not_enforcing() {
    for mode in [GateMode::Off, GateMode::Shadow] {
        let Some(f) = Fixture::new(mode).await else {
            return;
        };
        on_a_routine(&f).await;
        let out = f.raise(&f.seed.agent, HOST).await;
        assert_eq!(out.result(), EgressApprovalResult::NotEnforcing);
        assert_eq!(f.switch_events("policy.destination_refused").await.len(), 0);
        f.seed.cleanup().await;
    }
}
