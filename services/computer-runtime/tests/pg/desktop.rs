//! Desktop rows against Postgres: display allocation and ownership.

use sqlx::postgres::PgPool;
use tonic::Code;

use crate::common::pg::{env, seed, ulid, vms_undisturbed};
use crate::common::{scoped, shared};

/// Adds a second agent owned by `user`.
async fn add_agent(pool: &PgPool, user: &str) -> String {
    let agent = ulid();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(&agent)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    agent
}

#[tokio::test]
async fn desktops_get_distinct_stable_displays_and_follow_start_and_stop() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let b = add_agent(&e.admin, &user).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();

    // Racing allocations for two agents never share a display; repeats keep the agent's own.
    let calls: Vec<_> = [&a, &b, &a, &b]
        .into_iter()
        .map(|agent| {
            let (lc, key, agent) = (e.lifecycle.clone(), shared(&user), agent.clone());
            tokio::spawn(async move {
                let row = lc.ensure_desktop(&key, &agent).await.unwrap().0;
                (agent, row.display)
            })
        })
        .collect();
    let mut seen = std::collections::HashMap::new();
    for c in calls {
        let (agent, display) = c.await.unwrap();
        assert_eq!(*seen.entry(agent).or_insert(display), display);
    }
    let mut displays: Vec<i32> = seen.values().copied().collect();
    displays.sort_unstable();
    assert_eq!(displays, vec![1, 2]);

    e.lifecycle.stop_desktop(&shared(&user), &a).await.unwrap();
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let states: Vec<(String, String)> = sqlx::query_as(
        "SELECT agent_id::text, state FROM computer.desktop WHERE vm_id = $1::text ORDER BY display",
    )
    .bind(&vm.id)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    let state_of = |agent: &str| states.iter().find(|(id, _)| id == agent).unwrap().1.clone();
    assert_eq!(
        (state_of(&a), state_of(&b)),
        ("closed".into(), "active".into())
    );
}

#[tokio::test]
async fn a_desktop_for_an_agent_the_user_does_not_own_is_refused() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let (_, foreign) = seed(&e.admin).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let err = e
        .lifecycle
        .ensure_desktop(&shared(&user), &foreign)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
}
