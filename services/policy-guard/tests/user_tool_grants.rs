//! User and MCP tool grants (#336): an `mcp_<ULID>_<name>` tool that the Agent Registry grants
//! decides as intended. The allow grant, the always-ask rule and the deny rule are seeded in the
//! shape the registry writes them (`db/migrations/0064_tool_grants.sql`), and the guard reads
//! them back from `policy."grant"` / `policy.policy_rule` (DB-gated on `DATABASE_URL`; the risk
//! class is a fake).
mod common;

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

/// A harness whose grants and rules come from the real `policy` rows.
fn harness(pool: sqlx::PgPool) -> Harness {
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    h.deps.principals = Arc::new(DbPrincipals { pool });
    h
}

/// Sets the risk class the fake registry reports: a read when `read`, else a reversible write.
fn set_read(h: &Harness, read: bool) {
    h.risk.read.store(read, Ordering::SeqCst);
}

fn action_request(seed: &Seed, tool: &str, action: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = format!("{tool}@1:{action}");
    req
}

/// An agent-scope rule on `tool:action`, shaped as the registry's per-action rule writes it.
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

    // 1. The read action has no rule: the grant allows it and it dispatches once.
    set_read(&h, true);
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, READ))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1, "the read ALLOW dispatches once");

    // 2. The write action matches the always-ask rule: ASK, and nothing dispatches.
    set_read(&h, false);
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, WRITE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    assert_eq!(out.reason, "always_ask_rule");
    assert_eq!(h.dispatches(), 1, "the ASK dispatches nothing");

    // 3. The delete action matches the deny rule: BLOCK at the user-rules stage.
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, DELETE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "rule_deny");
    assert_eq!(h.dispatches(), 1, "the denied delete dispatches nothing");

    // 4. A sibling agent of the same user has no grant for the tool: BLOCK with no_grant.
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

/// #804 acceptance: an agent granted one action of an MCP tool is refused another action of the
/// same tool, with the real `actions` column read back through the guard's grant lookup.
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

    // A tool ref without an action does not parse, names no tool and finds no grant.
    let mut req = seed.request();
    req.tool_ref = format!("{tool}@1");
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");

    // A legacy grant (NULL actions) fails closed (#830): it covers no action, not even a listed one.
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

/// #804 G4: an MCP tool the agent holds, called with an action nothing lists (not in the grant,
/// not known to the registry, another case of a granted one, a wildcard), is blocked and
/// dispatches nothing. The grant gate answers when the registry knows the tool;
/// `tool_unknown` answers first when the registry does not know the ref (the dependency stage
/// runs before the grant gate).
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

    // An action with padding does not parse as a ref, so it finds no grant at all.
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, "read "))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");
    assert_eq!(h.dispatches(), 1);

    // A registry that does not know the ref answers before the grant is consulted.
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

/// #804 L1: an action the grant does not list is blocked even when an always-ask rule matches it:
/// the user is never shown an approval card for it.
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

    // Listed, the same rule asks, as before.
    seed.set_grant_actions(&tool, Some(&[READ, WRITE])).await;
    let out = propose_action(&h.deps, &seed.agent, action_request(&seed, &tool, WRITE))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask, "{}", out.reason);

    seed.cleanup().await;
    seed.cleanup_grants().await;
}
