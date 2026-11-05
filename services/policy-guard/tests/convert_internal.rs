//! `ConvertApprovalToRule` for `internal:*` destinations (DB-gated on `DATABASE_URL`, fake clients).
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{
    ActionRequest, ConvertApprovalToRuleRequest, DecideApprovalRequest, GrantMode, Outcome,
};
use policy_guard::api::{convert_approval_to_rule, decide_approval, propose_action};
use policy_guard::store::Store;
use serde_json::{json, Value};
use tonic::Code;

const USER_TOKEN: &str = "sub-user";
const STEP_UP_TOKEN: &str = "sub-user:stepup";

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Allow;
    h.risk.computer_internal.store(true, Ordering::SeqCst);
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".into(), GrantMode::Allow));
    h.users.link(USER_TOKEN, &seed.user);
    Some((seed, h))
}

fn internal_request(seed: &Seed) -> ActionRequest {
    let mut req = seed.computer_request();
    req.destination = "internal:computer".into();
    req.credential_handle = String::new();
    req
}

/// Proposes `req` (an ask rule is seeded), approves it, and returns the approval id.
async fn approved(seed: &Seed, h: &Harness, req: &ActionRequest) -> String {
    approved_as(seed, h, req, USER_TOKEN).await
}

async fn approved_as(seed: &Seed, h: &Harness, req: &ActionRequest, token: &str) -> String {
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    let mut tx = seed.tx().await;
    let (hash,): (String,) =
        sqlx::query_as("SELECT encode(action_hash, 'hex') FROM policy.approval WHERE id = $1")
            .bind(&out.approval_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    let decide = DecideApprovalRequest {
        approval_id: out.approval_id.clone(),
        approve: true,
        action_hash: hash,
        user_oidc_token: token.into(),
        ..Default::default()
    };
    decide_approval(&h.deps, decide).await.unwrap();
    out.approval_id
}

async fn convert(h: &Harness, id: &str) -> Result<String, tonic::Status> {
    convert_as(h, id, USER_TOKEN).await
}

async fn convert_as(h: &Harness, id: &str, token: &str) -> Result<String, tonic::Status> {
    let req = ConvertApprovalToRuleRequest {
        approval_id: id.into(),
        user_oidc_token: token.into(),
    };
    convert_approval_to_rule(&h.deps, req)
        .await
        .map(|r| r.rule_id)
}

async fn conditions_of(seed: &Seed, rule_id: &str) -> Value {
    let mut tx = seed.tx().await;
    let (text,): (String,) =
        sqlx::query_as("SELECT conditions::text FROM policy.policy_rule WHERE id = $1::text")
            .bind(rule_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    serde_json::from_str(&text).unwrap()
}

fn assert_not_convertible(err: &tonic::Status) {
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "not_convertible");
}

#[tokio::test]
async fn internal_destination_converts_to_tool_only_rule_that_allows_again() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    seed.add_rule("ask", false).await;
    let req = internal_request(&seed);
    let id = approved(&seed, &h, &req).await;
    let rule_id = convert(&h, &id).await.unwrap();
    let want = json!({"tool_ref": req.tool_ref});
    assert_eq!(conditions_of(&seed, &rule_id).await, want);
    let mut again = req.clone();
    again.request_id = common::new_id();
    let out = propose_action(&h.deps, &seed.agent, again).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    seed.cleanup().await;
}

#[tokio::test]
async fn external_destination_keeps_host_condition() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    seed.add_rule("ask", false).await;
    let req = seed.request();
    let id = approved(&seed, &h, &req).await;
    let rule_id = convert(&h, &id).await.unwrap();
    let want = json!({"tool_ref": req.tool_ref, "destination_host": "api.example.com"});
    assert_eq!(conditions_of(&seed, &rule_id).await, want);
    seed.cleanup().await;
}

#[tokio::test]
async fn unparseable_external_destination_is_not_convertible() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    seed.add_rule("ask", false).await;
    let id = approved(&seed, &h, &seed.request()).await;
    let sql = "UPDATE policy.approval SET action = jsonb_set(action, '{destination}', \
               '\"https://\"') WHERE id = $1::text";
    seed.exec(sql, &id).await;
    assert_not_convertible(&convert(&h, &id).await.unwrap_err());
    seed.cleanup().await;
}

#[tokio::test]
async fn always_ask_internal_approval_is_not_convertible() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    seed.add_rule("allow", true).await;
    let id = approved(&seed, &h, &internal_request(&seed)).await;
    assert_not_convertible(&convert(&h, &id).await.unwrap_err());
    seed.cleanup().await;
}

#[tokio::test]
async fn install_packages_asks_despite_allow_rule_and_is_never_convertible() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    h.risk.irreversible.store(true, Ordering::SeqCst);
    seed.add_rule("allow", false).await;
    let mut req = internal_request(&seed);
    req.tool_ref = "computer@1:install_packages".into();
    req.arguments = br#"{"packages":["jq"]}"#.to_vec();
    let id = approved_as(&seed, &h, &req, STEP_UP_TOKEN).await;
    let err = convert_as(&h, &id, STEP_UP_TOKEN).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(
        err.message(),
        "Package installs always need approval; no rule was saved."
    );
    seed.cleanup().await;
}
