use super::common;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use common::{connect, new_id, DbPrincipals, Harness, Seed};
use guard_proto::guard::v1::{ActionRequest, Outcome};
use policy_guard::api::propose_action;
use policy_guard::clients::ClientError;
use policy_guard::store::Store;

const READ: &str = "read";
const WRITE: &str = "write";
const DELETE: &str = "delete";

fn harness(pool: sqlx::PgPool) -> Harness {
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    h.deps.principals = Arc::new(DbPrincipals { pool });
    h
}

fn set_read(h: &Harness, read: bool) {
    h.risk.read.store(read, Ordering::SeqCst);
}

fn action_request(seed: &Seed, tool: &str, action: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = format!("{tool}@1:{action}");
    req
}

async fn add_action_rule(seed: &Seed, tool: &str, action: &str, mode: &str, always_ask: bool) {
    let conditions = format!(r#"{{"tool_ref":"{tool}@*:{action}"}}"#);
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, \
         always_ask, created_from_approval_id) VALUES ($1::text, $2::text, 'agent', $3, \
         $4::jsonb, $5, $6, NULL)",
    )
    .bind(new_id())
    .bind(&seed.user)
    .bind(&seed.agent)
    .bind(conditions)
    .bind(mode)
    .bind(always_ask)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn user_mcp_tool_grant_decides_read_allow_write_ask_deny_block_and_no_grant_block() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let tool = format!("mcp_{}_notion", new_id());
    seed.add_grant(&tool).await;
    add_action_rule(&seed, &tool, WRITE, "ask", true).await;
    add_action_rule(&seed, &tool, DELETE, "deny", false).await;
    let h = harness(pool);

    set_read(&h, true);
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, READ))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1, "the read ALLOW dispatches once");

    set_read(&h, false);
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, WRITE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.reason, "always_ask_rule");
    assert_eq!(h.dispatches(), 1, "the ASK dispatches nothing");

    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, DELETE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "rule_deny");
    assert_eq!(h.dispatches(), 1, "the denied delete dispatches nothing");

    let sibling = seed.sibling().await;
    let out = propose_action(
        &h.deps,
        &sibling.agent,
        action_request(&sibling, &tool, READ),
    )
    .await
    .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");
    assert_eq!(
        h.dispatches(),
        1,
        "the sibling's blocked read dispatches nothing"
    );

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn an_mcp_tool_without_a_registered_name_is_blocked_before_it_dispatches() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let tool = format!("mcp_{}_notion", new_id());
    seed.add_grant(&tool).await;
    let h = harness(pool);
    h.risk.mcp_unnamed.store(true, Ordering::SeqCst);

    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, READ))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "mcp_tool_missing");
    assert_eq!(h.dispatches(), 0, "the unnamed MCP tool dispatches nothing");

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn an_agent_granted_one_action_of_an_mcp_tool_is_refused_another_action_of_it() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let tool = format!("mcp_{}_notion", new_id());
    seed.add_grant(&tool).await;
    seed.set_grant_actions(&tool, Some(&[READ])).await;
    let h = harness(pool);
    set_read(&h, true);

    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, READ))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1, "the granted action dispatches once");

    for action in [DELETE, WRITE] {
        let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, action))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{action}");
        assert_eq!(out.reason, "action_not_granted", "{action}");
    }
    assert_eq!(h.dispatches(), 1, "a refused action dispatches nothing");

    let mut req = seed.request();
    req.tool_ref = format!("{tool}@1");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");

    seed.set_grant_actions(&tool, None).await;
    for action in [READ, DELETE] {
        let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, action))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{action}");
        assert_eq!(out.reason, "action_not_granted", "{action}");
    }

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn an_mcp_tool_called_with_an_unknown_action_is_blocked_and_dispatches_nothing() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let tool = format!("mcp_{}_notion", new_id());
    seed.add_grant(&tool).await;
    seed.set_grant_actions(&tool, Some(&[READ])).await;
    let h = harness(pool);
    set_read(&h, true);

    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, READ))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1);

    for action in ["nope", "READ", "Read", "*"] {
        let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, action))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{action}");
        assert_eq!(out.reason, "action_not_granted", "{action}");
    }
    assert_eq!(h.dispatches(), 1, "an unknown action dispatches nothing");

    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, "read "))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");
    assert_eq!(h.dispatches(), 1);

    *h.risk.single_failure.lock().unwrap() = Some(ClientError::NotFound);
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, "nope"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "tool_unknown");
    assert_eq!(h.dispatches(), 1);

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn an_ungranted_action_with_an_always_ask_rule_is_blocked_not_asked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let tool = format!("mcp_{}_notion", new_id());
    seed.add_grant(&tool).await;
    seed.set_grant_actions(&tool, Some(&[READ])).await;
    add_action_rule(&seed, &tool, WRITE, "ask", true).await;
    let h = harness(pool);
    set_read(&h, false);

    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, WRITE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block, "{}", out.reason);
    assert_eq!(out.reason, "action_not_granted");
    assert_eq!(h.dispatches(), 0);

    seed.set_grant_actions(&tool, Some(&[READ, WRITE])).await;
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, WRITE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask, "{}", out.reason);

    seed.cleanup().await;
    seed.cleanup_grants().await;
}
