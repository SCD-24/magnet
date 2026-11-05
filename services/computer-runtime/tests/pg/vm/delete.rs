//! Deleting an agent's own VM against Postgres: the row delete, the settings delete and the
//! `computer.deleted` event land together or not at all.

use computer_runtime::clock::Clock;
use computer_runtime::machine::DeleteReason;
use computer_runtime::settings::{Change, Settings};
use computer_runtime::store::VmStore;
use sqlx::postgres::PgPool;

use crate::common::isolated;
use crate::common::pg::{env, read_events, seed, vms_undisturbed, Env};

/// Payloads of the `computer.deleted` events of `vm_id`.
async fn deleted_events(pool: &PgPool, user: &str, vm_id: &str) -> Vec<serde_json::Value> {
    let rows: Vec<(serde_json::Value,)> = read_events(
        pool,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.deleted' \
         AND payload->>'vm_id' = $1 AND source = 'computer-runtime' AND trust = 'system'",
        vm_id,
    )
    .await;
    rows.into_iter().map(|(p,)| p).collect()
}

/// Saves isolated settings for `agent`.
async fn save_isolated(e: &Env, user: &str, agent: &str) {
    let change = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(user, agent, &change)
        .await
        .unwrap();
}

#[tokio::test]
async fn agent_deleted_removes_the_row_its_desktop_and_the_settings_with_one_event() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    save_isolated(&e, &user, &agent).await;
    let key = isolated(&user, &agent);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.ensure_desktop(&key, &agent).await.unwrap();

    let got = e
        .lifecycle
        .delete_own_computer(&user, &agent, DeleteReason::AgentDeleted)
        .await
        .unwrap();
    assert_eq!(got, Some(vm.id.clone()));
    assert_eq!(e.store.get(&key).await.unwrap(), None);
    assert_eq!(e.store.desktop(&vm, &agent).await.unwrap(), None);
    assert_eq!(
        e.lifecycle.settings(&user, &agent).await.unwrap(),
        Settings::DEFAULT
    );
    assert_eq!(
        deleted_events(&e.admin, &user, &vm.id).await,
        vec![serde_json::json!({
            "vm_id": vm.id,
            "agent_id": agent,
            "reason": "agent_deleted",
        })]
    );
    assert_eq!(e.driver.count("destroy"), 1);
}

#[tokio::test]
async fn a_stale_version_deletes_nothing_and_records_nothing() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    save_isolated(&e, &user, &agent).await;
    let key = isolated(&user, &agent);
    let mut stale = e.lifecycle.ensure_running(&key).await.unwrap();
    stale.version -= 1;

    let now = e.clock.now_secs();
    let removed = e
        .store
        .delete_vm(&stale, DeleteReason::AgentDeleted, now)
        .await
        .unwrap();
    assert!(!removed);
    assert!(e.store.get(&key).await.unwrap().is_some());
    assert!(e.lifecycle.settings(&user, &agent).await.unwrap().isolated);
    assert_eq!(deleted_events(&e.admin, &user, &stale.id).await.len(), 0);
}

#[tokio::test]
async fn agent_deleted_without_a_vm_removes_the_settings() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    save_isolated(&e, &user, &agent).await;

    let got = e
        .lifecycle
        .delete_own_computer(&user, &agent, DeleteReason::AgentDeleted)
        .await
        .unwrap();
    assert_eq!(got, None);
    assert_eq!(
        e.lifecycle.settings(&user, &agent).await.unwrap(),
        Settings::DEFAULT
    );
}
