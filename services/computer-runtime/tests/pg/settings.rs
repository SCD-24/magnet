//! Agent settings against Postgres: versioning, audit and placement.

use computer_runtime::machine::VmKind;
use computer_runtime::settings::Change;
use sqlx::postgres::PgPool;
use tonic::Code;

use crate::common::pg::{env, read_events, seed, vms_undisturbed};
use crate::common::{isolated, shared};

/// Payloads of the `computer.settings_changed` events of `agent`, in version order.
async fn settings_events(pool: &PgPool, user: &str, agent: &str) -> Vec<serde_json::Value> {
    let mut rows: Vec<(serde_json::Value,)> = read_events(
        pool,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.settings_changed' \
         AND payload->>'agent_id' = $1 AND source = 'computer-runtime' AND trust = 'system'",
        agent,
    )
    .await;
    rows.sort_by_key(|(p,)| p["version"].as_i64());
    rows.into_iter().map(|(p,)| p).collect()
}

#[tokio::test]
async fn shared_access_follows_the_stored_setting_on_an_isolated_vm() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let key = isolated(&user, &agent);
    let change = |shared_enabled, expected_version| Change {
        isolated: true,
        shared_enabled,
        expected_version,
    };

    // No settings row: off.
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    assert!(!e.lifecycle.shared_access(&vm, &agent).await.unwrap());

    // On: read live from computer.agent_settings, before any wake.
    e.lifecycle
        .update_settings(&user, &agent, &change(true, 0))
        .await
        .unwrap();
    assert!(e.lifecycle.shared_access(&vm, &agent).await.unwrap());
    let (_, _) = e.lifecycle.ensure_desktop(&key, &agent).await.unwrap();
    let synced = e.lifecycle.status(&key).await.unwrap();
    assert!(synced.shared_enabled);
    assert_eq!(synced.version, vm.version + 1);

    // Off again: denied at once, and the column follows at the next ensure_desktop.
    e.lifecycle
        .update_settings(&user, &agent, &change(false, 1))
        .await
        .unwrap();
    assert!(!e.lifecycle.shared_access(&synced, &agent).await.unwrap());
    e.lifecycle.ensure_desktop(&key, &agent).await.unwrap();
    let off = e.lifecycle.status(&key).await.unwrap();
    assert!(!off.shared_enabled);
    assert_eq!(off.version, synced.version + 1);

    // A shared VM always has the folder.
    let shared_vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    assert!(e.lifecycle.shared_access(&shared_vm, &agent).await.unwrap());
}

#[tokio::test]
async fn settings_are_versioned_audited_and_decide_placement() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let defaults = e.lifecycle.settings(&user, &agent).await.unwrap();
    assert_eq!((defaults.isolated, defaults.version), (false, 0));
    assert_eq!(
        e.lifecycle.place(&user, &agent).await.unwrap().key.kind,
        VmKind::Shared
    );

    let change = |isolated, shared_enabled, expected_version| Change {
        isolated,
        shared_enabled,
        expected_version,
    };
    let saved = e
        .lifecycle
        .update_settings(&user, &agent, &change(true, true, 0))
        .await
        .unwrap();
    assert_eq!(
        (saved.isolated, saved.shared_enabled, saved.version),
        (true, true, 1)
    );
    let stale = e
        .lifecycle
        .update_settings(&user, &agent, &change(false, false, 0))
        .await
        .unwrap_err();
    assert_eq!(stale.code(), Code::Aborted);
    assert_eq!(
        e.lifecycle.place(&user, &agent).await.unwrap().key.kind,
        VmKind::Isolated
    );
    e.lifecycle
        .update_settings(&user, &agent, &change(false, true, 1))
        .await
        .unwrap();

    let events = settings_events(&e.admin, &user, &agent).await;
    let versions: Vec<_> = events
        .iter()
        .map(|p| p["version"].as_i64().unwrap())
        .collect();
    assert_eq!(
        versions,
        [1, 2],
        "one event per saved change, none for the refused one"
    );
}

#[tokio::test]
async fn settings_cannot_be_saved_for_an_agent_the_user_does_not_own() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let (owner, foreign) = seed(&e.admin).await;
    let err = e
        .lifecycle
        .update_settings(
            &user,
            &foreign,
            &Change {
                isolated: true,
                shared_enabled: false,
                expected_version: 0,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(settings_events(&e.admin, &owner, &foreign).await.len(), 0);
}
