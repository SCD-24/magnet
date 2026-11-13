//! Releasing a deleted agent's shared-VM desktop and control lock against Postgres (skipped
//! without `DATABASE_URL`, which CI sets): the delete path and the cross-tenant reconcile, under
//! `computer_service`'s grants and row-level security.
mod common;

use common::pg::{env, seed, ulid, Env};
use common::{scoped, shared};
use computer_runtime::control::Action;
use computer_runtime::machine::DeleteReason;
use sqlx::postgres::PgPool;

/// Runs `sql` (binds `user`, `agent`) on the plain pool scoped to `user`, as the seeding does.
async fn as_owner(pool: &PgPool, user: &str, agent: &str, sql: &'static str) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(sql)
        .bind(user)
        .bind(agent)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// A second agent of `user`.
async fn add_agent(pool: &PgPool, user: &str) -> String {
    let agent = ulid();
    let sql = "INSERT INTO registry.agent (id, owner_id, status) \
               VALUES ($2::text, $1::text, 'active')";
    as_owner(pool, user, &agent, sql).await;
    agent
}

/// The agents of `user` with a desktop row, and those with a control lock row, sorted.
async fn rows_of(e: &Env, user: &str) -> (Vec<String>, Vec<String>) {
    let mut tx = scoped(&e.admin, "computer_service", user).await;
    let read = |table: &'static str| {
        let sql = format!("SELECT agent_id::text FROM computer.{table} ORDER BY agent_id");
        sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(sql))
    };
    let desktops = read("desktop").fetch_all(&mut *tx).await.unwrap();
    let locks = read("control_lock").fetch_all(&mut *tx).await.unwrap();
    tx.rollback().await.unwrap();
    (desktops, locks)
}

/// A user with two agents, each with a desktop on the RUNNING shared VM and a control lock.
async fn two_agents(e: &Env) -> (String, String, String) {
    let (user, a) = seed(&e.admin).await;
    let b = add_agent(&e.admin, &user).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    for agent in [&a, &b] {
        e.lifecycle
            .ensure_desktop(&shared(&user), agent)
            .await
            .unwrap();
        let c = &e.lifecycle.control;
        c.apply(&user, agent, Action::TakeOver, Some(0))
            .await
            .unwrap();
    }
    (user, a, b)
}

#[tokio::test]
async fn agent_deleted_releases_its_desktop_and_lock_and_frees_the_display() {
    let Some(e) = env().await else { return };
    let (user, a, b) = two_agents(&e).await;
    for _ in 0..2 {
        let deleted = e
            .lifecycle
            .delete_own_computer(&user, &a, DeleteReason::AgentDeleted);
        assert_eq!(deleted.await.unwrap(), None);
    }
    assert_eq!(rows_of(&e, &user).await, (vec![b.clone()], vec![b]));

    let next = add_agent(&e.admin, &user).await;
    let (row, _) = e
        .lifecycle
        .ensure_desktop(&shared(&user), &next)
        .await
        .unwrap();
    assert_eq!(row.display, 1, "the released display is reused");
}

#[tokio::test]
async fn the_reconcile_releases_a_purged_agents_rows_and_keeps_the_others() {
    let Some(e) = env().await else { return };
    let (user, a, b) = two_agents(&e).await;
    as_owner(
        &e.admin,
        &user,
        &a,
        "DELETE FROM registry.agent WHERE id = $2::text AND owner_id = $1::text",
    )
    .await;

    // Other tests' rows may be released too, so only this user's rows are checked exactly.
    assert!(e.lifecycle.reconcile_orphans().await >= 2);
    assert_eq!(rows_of(&e, &user).await, (vec![b.clone()], vec![b.clone()]));
    e.lifecycle.reconcile_orphans().await;
    assert_eq!(rows_of(&e, &user).await, (vec![b.clone()], vec![b]));
}
