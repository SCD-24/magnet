//! Erasing a user's computers against Postgres: every VM row of the user, shared and isolated,
//! in every state, is destroyed and deleted with one `computer.deleted` event each; another user's
//! rows, desktops and events stay; the cold tier down changes nothing.

use computer_runtime::machine::{DeleteReason, Transition, VmState};
use computer_runtime::settings::Change;
use computer_runtime::store::{VmKey, VmRow, VmStore};
use sqlx::postgres::PgPool;
use tonic::Code;

use crate::common::pg::{env, read_events, seed, vms_undisturbed, Env};
use crate::common::{isolated, shared};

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

/// Drives the VM of `key` (started) to `state`.
async fn drive_to(e: &Env, key: &VmKey, state: VmState) -> VmRow {
    let lc = &e.lifecycle;
    let mut row = lc.ensure_running(key).await.unwrap();
    if state == VmState::Failed {
        let now = lc.status(key).await.unwrap().state_changed_at;
        return e
            .store
            .transition(&row, VmState::Failed, "vmm_lost", now, false, None)
            .await
            .unwrap()
            .unwrap();
    }
    for (to, edge) in [
        (VmState::Paused, Transition::Pause),
        (VmState::Hibernated, Transition::Hibernate),
        (VmState::Archived, Transition::Archive),
    ] {
        if row.state == state {
            break;
        }
        row = if edge == Transition::Pause {
            lc.sleep(key).await.unwrap()
        } else {
            lc.advance(&row, edge).await.unwrap()
        };
        assert_eq!(row.state, to);
    }
    assert_eq!(row.state, state);
    row
}

#[tokio::test]
async fn erases_the_shared_and_the_isolated_vm_in_every_state() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    for state in [
        VmState::Running,
        VmState::Paused,
        VmState::Hibernated,
        VmState::Archived,
        VmState::Failed,
    ] {
        let (user, agent) = seed(&e.admin).await;
        save_isolated(&e, &user, &agent).await;
        let shared_vm = drive_to(&e, &shared(&user), state).await;
        let own_vm = drive_to(&e, &isolated(&user, &agent), state).await;
        e.lifecycle
            .ensure_desktop(&isolated(&user, &agent), &agent)
            .await
            .ok();
        let before = e.driver.count("destroy");

        let erased = e.lifecycle.erase_user_computers(&user).await.unwrap();

        assert_eq!((erased.destroyed, erased.remaining), (2, 0), "{state}");
        assert_eq!(e.driver.count("destroy") - before, 2, "{state}");
        assert_eq!(
            e.store.list_user_vms(&user).await.unwrap(),
            vec![],
            "{state}"
        );
        assert_eq!(e.store.get(&shared(&user)).await.unwrap(), None);
        assert_eq!(e.store.get(&isolated(&user, &agent)).await.unwrap(), None);
        assert_eq!(e.store.desktop(&own_vm, &agent).await.unwrap(), None);
        assert_eq!(
            deleted_events(&e.admin, &user, &shared_vm.id).await,
            vec![serde_json::json!({
                "vm_id": shared_vm.id,
                "agent_id": null,
                "reason": DeleteReason::AccountErased.as_str(),
            })],
            "{state}"
        );
        assert_eq!(deleted_events(&e.admin, &user, &own_vm.id).await.len(), 1);
    }
}

#[tokio::test]
async fn running_it_twice_finds_nothing_the_second_time() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();

    let first = e.lifecycle.erase_user_computers(&user).await.unwrap();
    let second = e.lifecycle.erase_user_computers(&user).await.unwrap();

    assert_eq!((first.destroyed, first.remaining), (1, 0));
    assert_eq!((second.destroyed, second.remaining), (0, 0));
    assert_eq!(deleted_events(&e.admin, &user, &vm.id).await.len(), 1);
}

/// Cross-tenant negative test: erasing user A deletes none of user B's rows or events, asks the
/// driver for none of B's VMs, and leaves B's desktop; A's own session cannot see B's rows.
#[tokio::test]
async fn erasing_one_user_leaves_the_other_users_vms_rows_and_events() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (a, a_agent) = seed(&e.admin).await;
    let (b, b_agent) = seed(&e.admin).await;
    save_isolated(&e, &a, &a_agent).await;
    save_isolated(&e, &b, &b_agent).await;
    e.lifecycle.ensure_running(&shared(&a)).await.unwrap();
    e.lifecycle
        .ensure_running(&isolated(&a, &a_agent))
        .await
        .unwrap();
    let b_shared = e.lifecycle.ensure_running(&shared(&b)).await.unwrap();
    let b_own = e
        .lifecycle
        .ensure_running(&isolated(&b, &b_agent))
        .await
        .unwrap();
    e.lifecycle
        .ensure_desktop(&isolated(&b, &b_agent), &b_agent)
        .await
        .unwrap();
    let b_before = e.store.list_user_vms(&b).await.unwrap();
    assert_eq!(b_before.len(), 2);
    assert!(e
        .store
        .list_user_vms(&a)
        .await
        .unwrap()
        .iter()
        .all(|r| r.user_id == a));

    let erased = e.lifecycle.erase_user_computers(&a).await.unwrap();

    assert_eq!((erased.destroyed, erased.remaining), (2, 0));
    assert_eq!(e.store.list_user_vms(&a).await.unwrap(), vec![]);
    assert_eq!(e.store.list_user_vms(&b).await.unwrap(), b_before);
    assert!(e.store.desktop(&b_own, &b_agent).await.unwrap().is_some());
    for vm in [&b_shared, &b_own] {
        assert_eq!(deleted_events(&e.admin, &b, &vm.id).await.len(), 0);
        assert!(
            !e.driver
                .calls()
                .iter()
                .any(|c| c.op == "destroy" && c.vm_id == vm.id),
            "the driver was asked to destroy user B's vm"
        );
    }
    // The second user's erase takes exactly B's two.
    let erased = e.lifecycle.erase_user_computers(&b).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (2, 0));
}

#[tokio::test]
async fn an_unavailable_cold_tier_deletes_nothing_and_a_retry_finishes() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    save_isolated(&e, &user, &agent).await;
    let shared_vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    // This test's own fake driver (`env` makes one per test).
    e.driver.fail_cold_tier_on("destroy");

    let err = e.lifecycle.erase_user_computers(&user).await.unwrap_err();
    e.driver.succeed_on("destroy");

    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "cold_tier_unavailable")
    );
    let left = e.store.list_user_vms(&user).await.unwrap();
    assert_eq!(left.len(), 2);
    assert!(left.iter().all(|r| r.pending.is_none()), "claims released");
    assert_eq!(
        deleted_events(&e.admin, &user, &shared_vm.id).await.len(),
        0
    );

    let erased = e.lifecycle.erase_user_computers(&user).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (2, 0));
}
