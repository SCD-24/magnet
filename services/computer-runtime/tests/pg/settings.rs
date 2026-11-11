//! Agent settings against Postgres: versioning, audit and placement.

use computer_runtime::machine::VmKind;
use computer_runtime::settings::{Change, SettingsStore};
use computer_runtime::size::{SizeFailure, SizeRequest, VmSize};
use computer_runtime::store::VmStore;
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
        ..Change::default()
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
        ..Change::default()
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
                ..Change::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::PermissionDenied);
    assert_eq!(settings_events(&e.admin, &owner, &foreign).await.len(), 0);
}

#[tokio::test]
async fn a_size_is_stored_read_back_and_audited_and_a_failure_clears_with_a_new_size() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let big = SizeRequest {
        vcpus: Some(4),
        mem_mib: Some(8192),
        workspace_gib: Some(20),
    };
    let change = |size, expected_version| Change {
        isolated: true,
        expected_version,
        size,
        ..Change::default()
    };
    let saved = e
        .lifecycle
        .update_settings(&user, &agent, &change(big, 0))
        .await
        .unwrap();
    assert_eq!(saved.size, big);
    let events = settings_events(&e.admin, &user, &agent).await;
    assert_eq!(events[0]["vcpus"], 4);
    assert_eq!(events[0]["mem_mib"], 8192);
    assert_eq!(events[0]["workspace_gib"], 20);

    let key = isolated(&user, &agent);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    let booted = VmSize {
        vcpus: 4,
        mem_mib: 8192,
        workspace_gib: 20,
    };
    assert_eq!(vm.booted, Some(booted));
    assert_eq!(e.lifecycle.status(&key).await.unwrap().booted, Some(booted));

    let failed = Some(SizeFailure::HostMemoryInsufficient);
    SettingsStore::set_size_failure(&e.store, &user, &agent, failed)
        .await
        .unwrap();
    let held = e.lifecycle.settings(&user, &agent).await.unwrap();
    assert_eq!(
        (held.size_failure, held.version),
        (failed, 1),
        "no new version"
    );

    let same = e
        .lifecycle
        .update_settings(&user, &agent, &change(big, 1))
        .await
        .unwrap();
    assert_eq!(same.size_failure, failed, "the same size is no new size");

    let cleared = e
        .lifecycle
        .update_settings(&user, &agent, &change(SizeRequest::default(), 2))
        .await
        .unwrap();
    assert_eq!(cleared.size, SizeRequest::default());
    assert_eq!(cleared.size_failure, None);
}

#[tokio::test]
async fn the_agents_on_a_vm_come_from_its_desktops_and_a_restart_reaches_the_real_store() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let change = Change {
        isolated: true,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(&user, &agent, &change)
        .await
        .unwrap();
    let key = isolated(&user, &agent);
    let vm = e.lifecycle.ensure_running(&key).await.unwrap();
    assert_eq!(
        VmStore::desktop_agents(&e.store, &vm).await.unwrap(),
        Vec::<String>::new()
    );
    VmStore::open_desktop(&e.store, &vm, &agent).await.unwrap();
    assert_eq!(
        VmStore::desktop_agents(&e.store, &vm).await.unwrap(),
        std::slice::from_ref(&agent)
    );

    let row = e
        .lifecycle
        .restart_to_apply(&user, &agent, false)
        .await
        .unwrap();
    assert_eq!(row.id, vm.id);
    assert!(row.version > vm.version);
}

#[tokio::test]
async fn root_enabled_is_off_by_default_per_agent_audited_and_cleared_by_a_save_that_omits_it() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other_user, other) = seed(&e.admin).await;
    let root_of = |u: &str, a: &str| {
        let lifecycle = e.lifecycle.clone();
        let (u, a) = (u.to_string(), a.to_string());
        async move { lifecycle.settings(&u, &a).await.unwrap().root_enabled }
    };
    assert!(!root_of(&user, &agent).await);
    let change = |root_enabled, expected_version| Change {
        root_enabled,
        expected_version,
        ..Change::default()
    };
    let on = e
        .lifecycle
        .update_settings(&user, &agent, &change(true, 0))
        .await
        .unwrap();
    assert!(on.root_enabled);
    assert!(root_of(&user, &agent).await);
    assert!(
        !root_of(&other_user, &other).await,
        "another agent stays off"
    );

    let off = e
        .lifecycle
        .update_settings(&user, &agent, &change(false, 1))
        .await
        .unwrap();
    assert!(
        !off.root_enabled,
        "a save replaces: omitting root clears it"
    );
    assert!(!root_of(&user, &agent).await);
    let events = settings_events(&e.admin, &user, &agent).await;
    let logged: Vec<_> = events.iter().map(|p| p["root_enabled"].clone()).collect();
    assert_eq!(logged, [true, false]);
}

#[tokio::test]
async fn shared_root_agents_are_read_under_the_users_tenant_only() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other_user, other) = seed(&e.admin).await;
    let change = |isolated, expected_version| Change {
        isolated,
        root_enabled: true,
        expected_version,
        ..Change::default()
    };
    for (u, a) in [(&user, &agent), (&other_user, &other)] {
        e.lifecycle
            .update_settings(u, a, &change(false, 0))
            .await
            .unwrap();
    }
    let roots = |u: &str| {
        let (store, u) = (e.store.clone(), u.to_string());
        async move { SettingsStore::shared_root_agents(&store, &u).await }
    };
    assert_eq!(roots(&user).await.unwrap(), std::slice::from_ref(&agent));
    assert_eq!(
        roots(&other_user).await.unwrap(),
        std::slice::from_ref(&other)
    );

    e.lifecycle
        .update_settings(&user, &agent, &change(true, 1))
        .await
        .unwrap();
    assert!(
        roots(&user).await.unwrap().is_empty(),
        "an isolated agent is not shared"
    );
    assert_eq!(roots(&other_user).await.unwrap(), [other]);
}
