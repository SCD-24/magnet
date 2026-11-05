//! The destination gate's research-only exception: what counts as a private-data tool comes from
//! the tool catalogue, never from a tool's name.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::gate::*;
use common::{new_id, DbPrincipals};
use policy_guard::config::GateMode;

#[tokio::test]
async fn an_agent_with_only_public_tools_skips_the_read_check_and_any_other_tool_ends_that() {
    let Some(mut f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    f.read_tools();
    f.h.deps.principals = Arc::new(DbPrincipals {
        pool: f.seed.pool.clone(),
    });
    f.seed.add_grant("web_fetch").await;
    f.seed.add_grant("web_search").await;
    let out = f.propose(f.fetch()).await;
    assert_allow(&out);
    assert_eq!(f.judge_calls(), 1);
    assert_allow(&f.propose(f.search()).await);
    f.seed.add_grant("files").await;
    assert_gate_ask(&f.propose(f.fetch()).await);
    f.seed.remove_grant("files").await;
    assert_allow(&f.propose(f.fetch()).await);
    f.seed.add_grant("no_such_tool").await;
    assert_gate_ask(&f.propose(f.fetch()).await);
    f.seed.cleanup_grants().await;
}

#[tokio::test]
async fn the_catalogue_decides_what_is_private_by_data_not_by_name() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let (store, user) = (&f.h.deps.store, &f.seed.user);
    for (tool, private) in [
        ("web_fetch", false),
        ("web_search", false),
        ("files", true),
        ("computer", true),
        ("routines", true),
        ("skills", true),
        ("secrets", true),
        ("rooms", true),
        ("", true),
    ] {
        let tools = [tool.to_string()];
        let got = store.has_private_data_tool(user, &tools).await.unwrap();
        assert_eq!(got, private, "{tool}");
    }
}

/// A user's own `http` tool with one read action on an outside domain.
async fn insert_read_connector(seed: &common::Seed, id: &str) {
    let mut tx = seed.tx().await;
    sqlx::query("INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2::text, 'http')")
        .bind(id)
        .bind(&seed.user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, \
         lint_status, redteam_status) VALUES ($1, 1, $2::text, \
         '{\"allowed_domains\":[\"api.example.com\"]}', '{\"read\":\"read\"}', 'passed', 'passed')",
    )
    .bind(id)
    .bind(&seed.user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn a_read_only_connector_counts_as_private() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    let id = format!("connector_{}", new_id());
    insert_read_connector(&f.seed, &id).await;
    let store = &f.h.deps.store;
    let private = store.has_private_data_tool(&f.seed.user, &[id]).await;
    assert!(private.unwrap());
}
