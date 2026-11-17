//! The worker-executed `memory` tool end to end (DB-gated on `DATABASE_URL`; the risk registry and
//! the judge are fakes): the guard decides and records, skips the judge, mints no token and
//! dispatches nothing; a sub-agent reaches it only inside its ceiling; in enforce a search that
//! names more than memory and skills labels the task; and an agent that holds `memory` is never
//! research-only, so a fetch to a host the user has not allowed asks.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;
use std::sync::Arc;

use common::gate::{assert_allow, assert_gate_ask, Fixture, CONNECTOR_HOST};
use common::sub_agent::{cleanup, tool_entry, tool_list, SubAgent};
use common::{connect, DbPrincipals, Harness, Seed};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::GateMode;
use policy_guard::eval::gate::{REASON_UNATTENDED, STAGE_GATE};
use policy_guard::store::Store;
use serde_json::json;

const MEMORY_DESTINATION: &str = "internal:memory";
const SEARCH_REF: &str = "memory@1:search";
const HARD_RULES: &str = "hard_rules";
/// Stage and reason of a search that skipped the judge.
const MEMORY_SEARCH: (Outcome, &str, &str) = (Outcome::Allow, "grant", "memory_search");

/// A `memory@1:search` of `seed`'s task over `sources` (argument keys in sorted order).
fn search_request(seed: &Seed, sources: &[&str]) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = SEARCH_REF.into();
    req.destination = MEMORY_DESTINATION.into();
    req.arguments = serde_json::to_vec(&json!({"query": "q", "sources": sources})).unwrap();
    req.credential_handle = String::new();
    req
}

fn grant_memory(h: &Harness) {
    let grant = ("memory".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(grant);
}

/// A harness (both gates off) and a lead's task; the agents hold `memory` when `granted`.
async fn setup(granted: bool) -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    if granted {
        grant_memory(&h);
    }
    Some((h, Seed::new(pool).await))
}

/// Proposes a search over `sources` with the registry reporting a read, as the tool's definition
/// does.
async fn search(h: &Harness, seed: &Seed, sources: &[&str]) -> ActionOutcome {
    h.risk.read.store(true, SeqCst);
    let req = search_request(seed, sources);
    let caller = req.agent_id.clone();
    propose_action(&h.deps, &caller, req).await.unwrap()
}

/// Proposes the default connector send as a write-irreversible action.
async fn irreversible_send(f: &Fixture) -> ActionOutcome {
    f.h.risk.read.store(false, SeqCst);
    f.h.risk.irreversible.store(true, SeqCst);
    let out = f.propose(f.seed.request()).await;
    f.h.risk.irreversible.store(false, SeqCst);
    out
}

fn verdict(out: &ActionOutcome) -> (Outcome, &str, &str) {
    (out.outcome(), out.stage.as_str(), out.reason.as_str())
}

fn blocked(reason: &str) -> (Outcome, &str, &str) {
    (Outcome::Block, HARD_RULES, reason)
}

/// The task's stored taint, read as the seeding role.
async fn stored_taint(seed: &Seed) -> Vec<String> {
    let mut tx = seed.tx().await;
    let (labels,): (Vec<String>,) =
        sqlx::query_as("SELECT inherited_taint FROM runtime.task WHERE id = $1::text")
            .bind(&seed.task)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    labels
}

#[tokio::test]
async fn a_granted_search_is_allowed_unjudged_untokened_and_not_dispatched() {
    let Some((h, seed)) = setup(true).await else {
        return;
    };
    let out = search(&h, &seed, &["memory", "history"]).await;
    assert_eq!(verdict(&out), MEMORY_SEARCH);
    assert_eq!(h.judge.calls.load(SeqCst), 0, "a search skips the judge");
    assert_ne!(out.decision_id, "");
    assert_eq!(out.execution_token, "");
    assert_eq!(out.result, Vec::<u8>::new());
    assert_eq!(h.dispatches(), 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_search_without_the_grant_is_refused() {
    let Some((h, seed)) = setup(false).await else {
        return;
    };
    let out = search(&h, &seed, &["memory"]).await;
    assert_eq!(verdict(&out), blocked("no_grant"));
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_sub_agent_searches_only_when_its_ceiling_holds_memory() {
    let Some((h, top)) = setup(true).await else {
        return;
    };
    let without = tool_list(&[tool_entry("mail", &["send"])]);
    let outside = SubAgent::spawned(&top, None, &without).await;
    let out = search(&h, &outside.task, &["memory"]).await;
    assert_eq!(verdict(&out), blocked("sub_agent_tool_not_granted"));
    let with = tool_list(&[tool_entry("memory", &["search"])]);
    let inside = SubAgent::spawned(&top, None, &with).await;
    let out = search(&h, &inside.task, &["memory"]).await;
    assert_eq!(verdict(&out), MEMORY_SEARCH);
    assert_eq!(h.dispatches(), 0);
    cleanup(&top).await;
}

#[tokio::test]
async fn in_enforce_only_a_search_beyond_memory_and_skills_labels_the_task() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    grant_memory(&f.h);
    f.allowlist(CONNECTOR_HOST).await;
    let out = search(&f.h, &f.seed, &["memory", "skills"]).await;
    assert_eq!(verdict(&out), MEMORY_SEARCH);
    assert_eq!(stored_taint(&f.seed).await, Vec::<String>::new());
    assert_allow(&irreversible_send(&f).await);
    let out = search(&f.h, &f.seed, &["history"]).await;
    assert_eq!(verdict(&out), MEMORY_SEARCH);
    assert_eq!(stored_taint(&f.seed).await, ["web"]);
    // The task is labelled now: a write-irreversible action needs approval.
    let asked = irreversible_send(&f).await;
    assert_eq!(verdict(&asked), (Outcome::Ask, "taint", "tainted_input"));
    assert_ne!(asked.approval_id, "");
    assert_eq!(f.h.dispatches(), 1, "only the first send was dispatched");
    f.seed.cleanup().await;
}

#[tokio::test]
async fn off_writes_no_label_for_a_history_search() {
    let Some(f) = Fixture::new(GateMode::Off).await else {
        return;
    };
    grant_memory(&f.h);
    let out = search(&f.h, &f.seed, &["history"]).await;
    assert_eq!(verdict(&out), MEMORY_SEARCH);
    assert_eq!(stored_taint(&f.seed).await, Vec::<String>::new());
    f.seed.cleanup().await;
}

#[tokio::test]
async fn an_agent_holding_memory_is_not_research_only_so_a_new_host_asks_after_a_search() {
    let Some(mut f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    f.h.deps.principals = Arc::new(DbPrincipals {
        pool: f.seed.pool.clone(),
    });
    for tool in ["web_fetch", "web_search", "memory"] {
        f.seed.add_grant(tool).await;
    }
    let (store, user) = (&f.h.deps.store, &f.seed.user);
    let held = ["memory".to_string()];
    assert!(store.has_private_data_tool(user, &held).await.unwrap());
    let out = search(&f.h, &f.seed, &["history"]).await;
    assert_eq!(verdict(&out), MEMORY_SEARCH);
    assert_eq!(stored_taint(&f.seed).await, ["web"]);
    // The host has no allowlist entry and no run grant: the fetch asks, it is not let through.
    assert_gate_ask(&f.propose(f.fetch()).await);
    let mut unattended = f.fetch();
    unattended.unattended = true;
    let out = f.propose(unattended).await;
    assert_eq!(
        verdict(&out),
        (Outcome::Block, STAGE_GATE, REASON_UNATTENDED)
    );
    // Without `memory` the agent holds only public tools: the same fetch passes as research-only,
    // so the ASK above came from holding `memory`.
    f.seed.remove_grant("memory").await;
    assert_allow(&f.propose(f.fetch()).await);
    f.seed.cleanup_grants().await;
    f.seed.cleanup().await;
}
