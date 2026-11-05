//! `ProposeAction` integration tests (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use common::{connect, lazy_store, new_id, Harness, Seed, MESSAGE_TEXT_SHA256, MESSAGE_TOOL_REF};
use guard_proto::guard::v1::Outcome;
use policy_guard::api::propose_action;
use policy_guard::store::Store;

#[tokio::test]
async fn allow_dispatches_once_and_replay_does_not() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.request();
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(first.outcome(), Outcome::Allow);
    assert!(!first.replayed);
    assert_eq!(h.dispatches(), 1);
    let again = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert!(again.replayed);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn allowed_computer_action_is_recorded_but_never_dispatched() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".into(), guard_proto::guard::v1::GrantMode::Allow));
    let mut req = seed.request();
    req.tool_ref = "computer@1:click".into();
    req.arguments = br#"{"x":1,"y":2}"#.to_vec();
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    assert_ne!(out.decision_id, "");
    assert_eq!(out.result, Vec::<u8>::new());
    assert_eq!(h.dispatches(), 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    let again = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert_eq!(again.decision_id, out.decision_id);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

/// A `files@1:write` request against the `internal:files` destination (tainted when asked).
fn files_request(
    seed: &Seed,
    destination: &str,
    tainted: bool,
) -> guard_proto::guard::v1::ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "files@1:write".into();
    req.destination = destination.into();
    req.arguments = br#"{"content":"x","path":"a.txt"}"#.to_vec();
    req.credential_handle = String::new();
    if tainted {
        req.taint = vec!["web".into()];
    }
    req
}

#[tokio::test]
async fn files_action_is_allowed_untokened_and_not_tightened_by_taint() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".into(), guard_proto::guard::v1::GrantMode::Allow));
    for tainted in [false, true] {
        let req = files_request(&seed, "internal:files", tainted);
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_eq!(out.outcome(), Outcome::Allow, "tainted={tainted}");
        assert_ne!(out.decision_id, "");
        assert_eq!(out.result, Vec::<u8>::new());
    }
    assert_eq!(h.dispatches(), 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn other_internal_destinations_are_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".into(), guard_proto::guard::v1::GrantMode::Allow));
    // Taint never turns a hard-rule block into anything else: no other internal:* is exempt.
    for tainted in [false, true] {
        for dest in ["internal:other", "internal:files/x", "internal:"] {
            let req = files_request(&seed, dest, tainted);
            let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
            assert_eq!(out.outcome(), Outcome::Block, "{dest} tainted={tainted}");
        }
    }
    // A non-runtime-executed tool may not use internal:files either.
    let mut req = seed.request();
    req.destination = "internal:files".into();
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn tainted_irreversible_files_delete_still_asks() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("files".into(), guard_proto::guard::v1::GrantMode::Allow));
    h.risk
        .irreversible
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let mut req = files_request(&seed, "internal:files", true);
    req.tool_ref = "files@1:delete".into();
    req.arguments = br#"{"path":"a.txt"}"#.to_vec();
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn tainted_http_write_still_asks() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let mut req = seed.request();
    req.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

const FETCH_URL: &str = "https://docs.example.org/page";

/// A `web_fetch@1:fetch` request bound to `url`, proposed to `destination`.
fn fetch_request(
    seed: &Seed,
    destination: &str,
    url: &str,
    cred: &str,
) -> guard_proto::guard::v1::ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "web_fetch@1:fetch".into();
    req.destination = destination.into();
    req.arguments = format!(r#"{{"url":"{url}"}}"#).into_bytes();
    req.credential_handle = cred.into();
    req
}

/// Harness whose `web_fetch` is a wildcard tool with an allow grant.
fn fetch_harness(pool: sqlx::PgPool, domains: &[&str]) -> Harness {
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("web_fetch".into(), guard_proto::guard::v1::GrantMode::Allow));
    *h.risk.fetch_domains.lock().unwrap() = domains.iter().map(|d| (*d).to_string()).collect();
    h.risk.read.store(true, std::sync::atomic::Ordering::SeqCst);
    h
}

fn verified_claims(token: &str) -> exec_token::Claims {
    let key = exec_token::SigningKey::from_secret_bytes("test", &[5u8; 32]).unwrap();
    let mut keys = exec_token::KeySet::new();
    assert!(keys.insert("test", &key.public_key_bytes(), 0, 4_000_000_000));
    exec_token::verify(token, &keys, policy_guard::token::unix_now()).unwrap()
}

#[tokio::test]
async fn wildcard_fetch_allows_with_url_host_and_capped_redirects() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = fetch_harness(pool, &["*"]);
    let req = fetch_request(&seed, FETCH_URL, FETCH_URL, "");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    let sent = h.exec.last.lock().unwrap().clone().unwrap();
    let claims = verified_claims(&sent.execution_token);
    assert_eq!(claims.dst.host, "docs.example.org");
    assert_eq!(claims.rd, Some(3));
    seed.cleanup().await;
}

#[tokio::test]
async fn fetch_destination_must_equal_url_argument() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = fetch_harness(pool, &["*"]);
    let req = fetch_request(&seed, "https://evil.example.net/x", FETCH_URL, "");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "destination_mismatch");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn fetch_ftp_destination_is_invalid() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = fetch_harness(pool, &["*"]);
    let ftp = "ftp://docs.example.org/page";
    let req = fetch_request(&seed, ftp, ftp, "");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "destination_invalid");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn wildcard_with_credential_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = fetch_harness(pool, &["*"]);
    let req = fetch_request(&seed, FETCH_URL, FETCH_URL, "h1");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "wildcard_with_credential");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn exact_domain_fetch_with_credential_still_works_without_redirect_budget() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = fetch_harness(pool, &["example.org"]);
    let req = fetch_request(&seed, FETCH_URL, FETCH_URL, "h1");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    let sent = h.exec.last.lock().unwrap().clone().unwrap();
    assert_eq!(verified_claims(&sent.execution_token).rd, None);
    let other = fetch_request(&seed, "https://other.net/p", "https://other.net/p", "h1");
    let out = propose_action(&h.deps, &seed.agent, other).await.unwrap();
    assert_eq!(out.reason, "domain_not_allowed");
    seed.cleanup().await;
}

#[tokio::test]
async fn taint_asks_for_write_and_allows_read_end_to_end() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let mut req = seed.request();
    req.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.reason, "tainted_input");
    assert_eq!(h.dispatches(), 0);
    h.risk.read.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut read = seed.request();
    read.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, read).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

/// Proposes the default request and returns the request the executor received.
async fn dispatched(read: bool) -> Option<(guard_proto::guard::v1::ExecuteRequest, Vec<u8>)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    h.risk.read.store(read, std::sync::atomic::Ordering::SeqCst);
    let req = seed.request();
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    let sent = h.exec.last.lock().unwrap().clone().unwrap();
    seed.cleanup().await;
    Some((sent, req.arguments))
}

#[tokio::test]
async fn dispatch_carries_bound_method_and_unchanged_arguments() {
    for (read, method) in [(false, "POST"), (true, "GET")] {
        let Some((sent, args)) = dispatched(read).await else {
            return;
        };
        assert_eq!(sent.method, method);
        assert_eq!(sent.arguments, args);
    }
}

#[tokio::test]
async fn same_request_id_different_args_rejected() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.request();
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    let mut other = req;
    other.arguments = br#"{"to":"x@y.z"}"#.to_vec();
    let err = propose_action(&h.deps, &seed.agent, other)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    assert_eq!(err.message(), "request_id_conflict");
    seed.cleanup().await;
}

#[tokio::test]
async fn concurrent_reuse_with_different_args_is_a_conflict() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.request();
    let mut other = req.clone();
    other.arguments = br#"{"to":"x@y.z"}"#.to_vec();
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req),
        propose_action(&h.deps, &seed.agent, other)
    );
    let codes = [a.as_ref().err(), b.as_ref().err()];
    assert_eq!(codes.iter().flatten().count(), 1);
    let err = codes.into_iter().flatten().next().unwrap();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    assert_eq!(err.message(), "request_id_conflict");
    assert_eq!(h.dispatches(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn definition_mismatch_block_is_persisted() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let mut req = seed.request();
    req.definition_version = "99".into();
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "definition_version_mismatch");
    assert_ne!(out.decision_id, "");
    let mut tx = seed.tx().await;
    let (n,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM policy.policy_decision WHERE request_id = $1::text \
         AND outcome = 'block'",
    )
    .bind(&req.request_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(n, 1);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

async fn persisted_decisions(seed: &Seed, request_id: &str) -> i64 {
    let mut tx = seed.tx().await;
    let (n,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM policy.policy_decision WHERE request_id = $1::text")
            .bind(request_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    n
}

#[tokio::test]
async fn message_to_owned_agent_allows_without_dispatch_and_replays() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.message_request(&new_id());
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(first.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 0);
    assert_eq!(first.result.len(), 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    let again = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(again.outcome(), Outcome::Allow);
    assert_eq!(again.decision_id, first.decision_id);
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn message_to_self_is_blocked_and_persisted() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let req = seed.message_request(&seed.agent);
    let out = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.stage, "hard_rules");
    assert_eq!(out.reason, "recipient_is_sender");
    assert_ne!(out.decision_id, "");
    assert_eq!(persisted_decisions(&seed, &req.request_id).await, 1);
    assert_eq!(seed.count_rows("policy.policy_decision").await, 1);
    assert_no_side_effects(&seed, &h).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn message_to_unowned_agent_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let other = new_id();
    h.principals.not_owned.lock().unwrap().insert(other.clone());
    let out = propose_action(&h.deps, &seed.agent, seed.message_request(&other))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.stage, "hard_rules");
    assert_eq!(out.reason, "recipient_not_owned");
    assert_no_side_effects(&seed, &h).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn message_to_unknown_recipient_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let mut req = seed.message_request(&new_id());
    req.destination = "agent:not-a-ulid".into();
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.stage, "hard_rules");
    assert_eq!(out.reason, "destination_invalid");
    assert_no_side_effects(&seed, &h).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn message_recipient_lookup_outage_is_retryable_and_unrecorded() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let other = new_id();
    h.principals
        .outage_for
        .lock()
        .unwrap()
        .insert(other.clone());
    let err = propose_action(&h.deps, &seed.agent, seed.message_request(&other))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(err.message(), "dependency_unavailable");
    assert_eq!(seed.count_rows("policy.policy_decision").await, 0);
    assert_no_side_effects(&seed, &h).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn message_deny_rule_on_pinned_ref_ignores_request_tool_ref() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_tool_rule("deny", MESSAGE_TOOL_REF).await;
    let mut req = seed.message_request(&new_id());
    req.tool_ref = "magnet.other".into();
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_no_side_effects(&seed, &h).await;
    seed.cleanup().await;
}

/// A blocked or failed message leaves no approval, token or dispatch behind.
async fn assert_no_side_effects(seed: &Seed, h: &Harness) {
    assert_eq!(seed.count_rows("policy.approval").await, 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    assert_eq!(h.dispatches(), 0);
}

async fn approval_action(seed: &Seed, request_id: &str) -> serde_json::Value {
    let mut tx = seed.tx().await;
    let (a,): (String,) =
        sqlx::query_as("SELECT action::text FROM policy.approval WHERE request_id = $1::text")
            .bind(request_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    serde_json::from_str(&a).unwrap()
}

#[tokio::test]
async fn message_ask_rule_then_approval_allows_once() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_tool_rule("ask", MESSAGE_TOOL_REF).await;
    let req = seed.message_request(&new_id());
    let asked = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(asked.outcome(), Outcome::Ask);
    assert_ne!(asked.approval_id, "");
    let mut tx = seed.tx().await;
    let (kind,): (String,) =
        sqlx::query_as("SELECT action->>'kind' FROM policy.approval WHERE request_id = $1::text")
            .bind(&req.request_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(kind, "MESSAGE");
    seed.set_approval_status(&req.request_id, "approved").await;
    let allowed = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(allowed.outcome(), Outcome::Allow);
    assert_eq!(h.dispatches(), 0);
    let replay = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(replay.outcome(), Outcome::Allow);
    assert_eq!(replay.decision_id, allowed.decision_id);
    seed.cleanup().await;
}

#[tokio::test]
async fn tainted_message_asks_at_the_taint_stage_while_untainted_is_allowed() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let recipient = new_id();
    let clean = seed.message_request(&recipient);
    let out = propose_action(&h.deps, &seed.agent, clean).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    let mut tainted = seed.message_request(&recipient);
    tainted.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, tainted).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.stage, "taint");
    assert_eq!(out.reason, "tainted_input");
    assert_ne!(out.approval_id, "");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

/// A task the runtime routed carries the owner agent's active definition version (#350): an
/// untainted MESSAGE proposal for it is ALLOW and the same with web taint is ASK `tainted_input`.
#[tokio::test]
async fn message_of_a_routed_task_with_a_pinned_version_allows_untainted_and_asks_tainted() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.exec(
        "UPDATE runtime.task SET definition_version = 7 WHERE id = $1::text",
        &seed.task,
    )
    .await;
    let recipient = new_id();
    let mut clean = seed.message_request(&recipient);
    clean.definition_version = "7".into();
    let out = propose_action(&h.deps, &seed.agent, clean).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    let mut tainted = seed.message_request(&recipient);
    tainted.definition_version = "7".into();
    tainted.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, tainted).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.stage, "taint");
    assert_eq!(out.reason, "tainted_input");
    seed.cleanup().await;
}

/// A task woken by a tainted turn carries its taint in the store (#378): a MESSAGE proposal with an
/// empty request taint is ASK `tainted_input` for it, and still ALLOW for an untainted task.
#[tokio::test]
async fn message_of_a_task_with_inherited_taint_asks_even_with_an_empty_request_taint() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let recipient = new_id();
    let clean = seed.message_request(&recipient);
    let out = propose_action(&h.deps, &seed.agent, clean).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow);
    seed.exec(
        "UPDATE runtime.task SET inherited_taint = '{web}' WHERE id = $1::text",
        &seed.task,
    )
    .await;
    let clean = seed.message_request(&recipient);
    assert_eq!(clean.taint, Vec::<String>::new());
    let out = propose_action(&h.deps, &seed.agent, clean).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.stage, "taint");
    assert_eq!(out.reason, "tainted_input");
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

/// The failure mode the runtime pinning prevents: a task without a version blocks every proposal.
#[tokio::test]
async fn message_of_a_task_without_a_pinned_version_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.exec(
        "UPDATE runtime.task SET definition_version = NULL WHERE id = $1::text",
        &seed.task,
    )
    .await;
    let req = seed.message_request(&new_id());
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "definition_version_unset");
    seed.cleanup().await;
}

#[tokio::test]
async fn message_arguments_hold_only_the_text_hash() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    seed.add_tool_rule("ask", MESSAGE_TOOL_REF).await;
    let req = seed.message_request(&new_id());
    let asked = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(asked.outcome(), Outcome::Ask);
    let action = approval_action(&seed, &req.request_id).await;
    let args = action["arguments"].as_object().unwrap();
    assert!(!args.contains_key("text"));
    assert_eq!(args["text_sha256"], MESSAGE_TEXT_SHA256);
    assert!(!action.to_string().contains("\"text\":"));
    seed.cleanup().await;
}

#[tokio::test]
async fn agent_mismatch_is_permission_denied() {
    let h = Harness::new(lazy_store());
    let seed_req = guard_proto::guard::v1::ActionRequest::default();
    let err = propose_action(&h.deps, "someone-else", seed_req)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
}
