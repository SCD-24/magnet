//! `tool.outcome` events of `ProposeAction` (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use common::{connect, new_id, set_control_lock, Harness, Seed, MESSAGE_TOOL_REF};
use guard_proto::guard::v1::{GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::clients::ClientError;
use policy_guard::store::Store;

const EVENT: &str = "tool.outcome";
const SECRET_URL: &str = "https://secret-host.invalid/path?sig=SENTINEL-URL-9f3a";
const SECRET_TOKEN: &str = "SENTINEL-TOKEN-b71c";
const SECRET_PATH: &str = "/home/sentinel/SENTINEL-PATH-4d2e.txt";

/// A request whose argument values are distinctive sentinels (keys deliberately unsorted).
fn sentinel_request(seed: &Seed) -> guard_proto::guard::v1::ActionRequest {
    let mut req = seed.request();
    req.arguments = serde_json::to_vec(&serde_json::json!({
        "url": SECRET_URL, "token": SECRET_TOKEN, "path": SECRET_PATH,
    }))
    .unwrap();
    req
}

/// No sentinel appears in any serialized `tool.outcome` payload of the task.
async fn assert_value_free(seed: &Seed) {
    for payload in seed.task_events(EVENT).await {
        let text = payload.to_string();
        for secret in ["SENTINEL", SECRET_URL, SECRET_TOKEN, SECRET_PATH] {
            assert!(!text.contains(secret), "{secret} leaked into {text}");
        }
    }
}

#[tokio::test]
async fn allow_appends_one_ok_outcome_with_names_and_result_size() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = sentinel_request(&seed);
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    let events = seed.task_events(EVENT).await;
    assert_eq!(events.len(), 1);
    let e = &events[0];
    assert_eq!(e["status"], "ok");
    assert_eq!(e["errorClass"], "ok");
    assert_eq!(e["taskId"], seed.task);
    assert_eq!(e["agentId"], seed.agent);
    assert_eq!(e["toolRef"], req.tool_ref);
    assert_eq!(e["action"], "send");
    assert_eq!(e["requestId"], req.request_id);
    assert_eq!(e["decisionId"], out.decision_id);
    assert_eq!(e["callShape"]["tool"], req.tool_ref);
    assert_eq!(
        e["callShape"]["names"],
        serde_json::json!(["path", "token", "url"])
    );
    assert_eq!(e["resultBytes"], out.result.len());
    assert!(e["durationMs"].is_u64());
    assert_eq!(
        seed.task_event_origins(EVENT).await,
        vec![("policy-guard".to_string(), "system".to_string())]
    );
    seed.cleanup().await;
}

#[tokio::test]
async fn failed_dispatch_appends_one_error_outcome() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.exec.fail.lock().unwrap() = Some(ClientError::Unavailable("down".into()));
    let err = propose_action(&h.deps, &seed.agent, sentinel_request(&seed))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    let events = seed.task_events(EVENT).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["status"], "error");
    assert_eq!(events[0]["errorClass"], "dispatch:Unavailable");
    assert!(events[0].get("resultBytes").is_none());
    assert_value_free(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn blocked_tool_call_appends_one_blocked_outcome() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_deny_rule().await;
    let out = propose_action(&h.deps, &seed.agent, sentinel_request(&seed))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(h.dispatches(), 0);
    let events = seed.task_events(EVENT).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["status"], "blocked");
    assert_eq!(events[0]["errorClass"], "blocked");
    assert_eq!(events[0]["decisionId"], out.decision_id);
    assert_value_free(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn control_held_block_appends_not_run_control_held_outcome() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    // The grant gate runs before the control-lock check (#804 L1): without a grant the call is
    // blocked as `no_grant`, so grant the tool to reach the control-held block.
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".into(), GrantMode::Allow));
    set_control_lock(&seed, "user").await;
    let out = propose_action(&h.deps, &seed.agent, seed.computer_request())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "control_held_by_user");
    let events = seed.task_events(EVENT).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["status"], "blocked");
    assert_eq!(events[0]["errorClass"], "not_run:control_held");
    seed.exec(
        "DELETE FROM computer.control_lock WHERE user_id = $1::public.ulid",
        &seed.user,
    )
    .await;
    seed.cleanup().await;
}

#[tokio::test]
async fn other_block_keeps_generic_blocked_class() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_deny_rule().await;
    let out = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_ne!(out.reason, "control_held_by_user");
    let events = seed.task_events(EVENT).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["status"], "blocked");
    assert_eq!(events[0]["errorClass"], "blocked");
    seed.cleanup().await;
}

#[tokio::test]
async fn ask_appends_no_outcome() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_rule("ask", true).await;
    let out = propose_action(&h.deps, &seed.agent, sentinel_request(&seed))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(seed.task_events(EVENT).await.len(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn blocked_message_appends_no_outcome() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_tool_rule("deny", MESSAGE_TOOL_REF).await;
    let out = propose_action(&h.deps, &seed.agent, seed.message_request(&new_id()))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(seed.task_events(EVENT).await.len(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn no_argument_value_reaches_any_outcome_payload() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    propose_action(&h.deps, &seed.agent, sentinel_request(&seed))
        .await
        .unwrap();
    assert_eq!(seed.task_events(EVENT).await.len(), 1);
    assert_value_free(&seed).await;
    seed.cleanup().await;
}
