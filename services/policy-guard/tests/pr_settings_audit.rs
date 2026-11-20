//! The `policy.pr_approval_changed` event `SetPrApproval` appends in the transaction of a change:
//! old and new values, nothing for a no-op or a refusal, user scope (DB-gated on `DATABASE_URL`;
//! the event insert is checked by the Guard login's `policy_guard_insert_types` policy).
#![allow(clippy::result_large_err)]
mod common;

use common::gate::{Fixture, STEP_UP_TOKEN, TOKEN};
use common::Seed;
use guard_proto::guard::v1::{PrChoice, SetPrApprovalRequest};
use policy_guard::api::set_pr_approval;
use policy_guard::config::GateMode;
use serde_json::{json, Value};

const EVENT: &str = "policy.pr_approval_changed";

fn req(token: &str) -> SetPrApprovalRequest {
    SetPrApprovalRequest {
        user_oidc_token: token.into(),
        ..Default::default()
    }
}

fn open(token: &str, choice: PrChoice) -> SetPrApprovalRequest {
    SetPrApprovalRequest {
        open_pr: Some(choice as i32),
        ..req(token)
    }
}

async fn set(f: &Fixture, req: SetPrApprovalRequest) {
    set_pr_approval(&f.h.deps, req).await.unwrap();
}

/// The payloads of the user's audit events, oldest first.
async fn payloads(f: &Fixture) -> Vec<Value> {
    let rows = f.switch_events(EVENT).await;
    rows.into_iter().map(|(_, payload)| payload).collect()
}

/// One choice's side of the payload.
fn pair(from: Option<&str>, to: Option<&str>) -> Value {
    json!({"from": from, "to": to})
}

fn change(open_pr: &Value, merge_pr: &Value, user: &str) -> Value {
    json!({"open_pr": open_pr, "merge_pr": merge_pr, "changed_by": user})
}

#[tokio::test]
async fn a_change_appends_one_event_with_the_old_and_new_values() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    let user = f.seed.user.clone();
    set(&f, open(TOKEN, PrChoice::Ask)).await;
    let both = SetPrApprovalRequest {
        merge_pr: Some(PrChoice::Ask as i32),
        ..open(STEP_UP_TOKEN, PrChoice::Auto)
    };
    set(&f, both).await;
    let expected = [
        change(&pair(None, Some("ask")), &pair(None, None), &user),
        change(
            &pair(Some("ask"), Some("auto")),
            &pair(None, Some("ask")),
            &user,
        ),
    ];
    assert_eq!(payloads(&f).await, expected);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_clear_is_recorded_as_a_change_to_null() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    let user = f.seed.user.clone();
    set(&f, open(STEP_UP_TOKEN, PrChoice::Auto)).await;
    let clear = SetPrApprovalRequest {
        clear_open_pr: true,
        ..req(TOKEN)
    };
    set(&f, clear).await;
    let events = payloads(&f).await;
    let cleared = change(&pair(Some("auto"), None), &pair(None, None), &user);
    assert_eq!(events.last(), Some(&cleared));
    assert_eq!(events.len(), 2);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_repeat_of_the_stored_value_and_a_refusal_append_nothing() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    set(&f, open(TOKEN, PrChoice::Ask)).await;
    set(&f, open(TOKEN, PrChoice::Ask)).await;
    let clear_merge = SetPrApprovalRequest {
        clear_merge_pr: true,
        ..req(TOKEN)
    };
    set(&f, clear_merge).await;
    let refused = set_pr_approval(&f.h.deps, open(TOKEN, PrChoice::Auto)).await;
    assert!(refused.is_err());
    assert_eq!(payloads(&f).await.len(), 1);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn the_event_is_the_users_own_and_holds_no_token() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    set(&f, open(STEP_UP_TOKEN, PrChoice::Auto)).await;
    let stranger = Seed::new(f.seed.pool.clone()).await;
    let mut tx = stranger.tx().await;
    let seen: (i64,) = sqlx::query_as("SELECT count(*) FROM event_log.event WHERE type = $1")
        .bind(EVENT)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(seen.0, 0);
    let text = payloads(&f).await[0].to_string();
    assert!(
        !text.contains(STEP_UP_TOKEN) && !text.contains(TOKEN),
        "{text}"
    );
    f.seed.cleanup_dev().await;
}
