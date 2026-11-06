//! `ConvertApprovalToRule` for `start_program` (DB-gated on `DATABASE_URL`, fake clients).
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{
    ActionRequest, ConvertApprovalToRuleRequest, DecideApprovalRequest, GrantMode, Outcome,
};
use policy_guard::api::{convert_approval_to_rule, decide_approval, propose_action};
use policy_guard::store::Store;
use tonic::Code;

const USER_TOKEN: &str = "sub-user";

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

fn start_program(seed: &Seed, arguments: &str) -> ActionRequest {
    let mut req = seed.computer_request();
    req.destination = "internal:computer".into();
    req.credential_handle = String::new();
    req.tool_ref = "computer@1:start_program".into();
    req.arguments = arguments.as_bytes().to_vec();
    req
}

async fn approved(seed: &Seed, h: &Harness, req: &ActionRequest) -> String {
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
        user_oidc_token: USER_TOKEN.into(),
        ..Default::default()
    };
    decide_approval(&h.deps, decide).await.unwrap();
    out.approval_id
}

async fn convert(h: &Harness, id: &str) -> Result<String, tonic::Status> {
    let req = ConvertApprovalToRuleRequest {
        approval_id: id.into(),
        user_oidc_token: USER_TOKEN.into(),
    };
    convert_approval_to_rule(&h.deps, req)
        .await
        .map(|r| r.rule_id)
}

#[tokio::test]
async fn desktop_start_program_is_never_convertible() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    seed.add_rule("allow", false).await;
    let req = start_program(&seed, r#"{"command":"xterm","desktop":true,"name":"app"}"#);
    let id = approved(&seed, &h, &req).await;
    let err = convert(&h, &id).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(
        err.message(),
        "Desktop programs always need approval; no rule was saved."
    );
    seed.cleanup().await;
}

#[tokio::test]
async fn plain_start_program_still_converts() {
    for arguments in [
        r#"{"command":"xterm","name":"app"}"#,
        r#"{"command":"xterm","desktop":false,"name":"app"}"#,
    ] {
        let Some((seed, h)) = setup().await else {
            return;
        };
        seed.add_rule("ask", false).await;
        let id = approved(&seed, &h, &start_program(&seed, arguments)).await;
        convert(&h, &id).await.unwrap();
        seed.cleanup().await;
    }
}
