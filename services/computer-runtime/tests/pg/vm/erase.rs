use computer_runtime::machine::{DeleteReason, Transition, VmState};
use computer_runtime::settings::Change;
use computer_runtime::store::{VmKey, VmRow, VmStore};
use sqlx::postgres::PgPool;
use tonic::Code;

use crate::common::pg::{env, read_events, seed, ulid, vms_undisturbed, Env};
use crate::common::{isolated, shared};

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

async fn request_erasure(e: &Env, user: &str, state: &str, grace_over: bool) {
    let (requested, grace) = if grace_over {
        ("now() - interval '20 days'", "now() - interval '5 days'")
    } else {
        ("now()", "now() + interval '14 days'")
    };
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    let sql = format!(
        "INSERT INTO registry.erasure_request \
         (id, user_id, reauth_at, requested_at, grace_until, state, cancelled_at) \
         VALUES ($1::text, $2::text, now(), {requested}, {grace}, $3, \
         CASE WHEN $3 = 'cancelled' THEN now() END)"
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(ulid())
        .bind(user)
        .bind(state)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn running_erasure(e: &Env, user: &str) {
    request_erasure(e, user, "running", true).await;
}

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
        running_erasure(&e, &user).await;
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
    running_erasure(&e, &user).await;

    let first = e.lifecycle.erase_user_computers(&user).await.unwrap();
    let second = e.lifecycle.erase_user_computers(&user).await.unwrap();

    assert_eq!((first.destroyed, first.remaining), (1, 0));
    assert_eq!((second.destroyed, second.remaining), (0, 0));
    assert_eq!(deleted_events(&e.admin, &user, &vm.id).await.len(), 1);
}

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
    running_erasure(&e, &a).await;
    running_erasure(&e, &b).await;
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
    running_erasure(&e, &user).await;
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

async fn refused_and_untouched(e: &Env, user: &str, expected_rows: usize) {
    let before = e.driver.count("destroy");
    let err = e.lifecycle.erase_user_computers(user).await.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::FailedPrecondition, "erasure_not_running")
    );
    assert_eq!(
        e.driver.count("destroy"),
        before,
        "the driver destroyed a vm"
    );
    assert_eq!(
        e.store.list_user_vms(user).await.unwrap().len(),
        expected_rows
    );
}

#[tokio::test]
async fn only_a_running_erasure_request_past_its_grace_period_lets_the_vms_go() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };

    let (none, _) = seed(&e.admin).await;
    e.lifecycle.ensure_running(&shared(&none)).await.unwrap();
    refused_and_untouched(&e, &none, 1).await;

    for (state, grace_over) in [
        ("pending", false),
        ("pending", true),
        ("cancelled", true),
        ("done", true),
    ] {
        let (user, _) = seed(&e.admin).await;
        request_erasure(&e, &user, state, grace_over).await;
        e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
        refused_and_untouched(&e, &user, 1).await;
    }

    let (early, _) = seed(&e.admin).await;
    request_erasure(&e, &early, "running", false).await;
    e.lifecycle.ensure_running(&shared(&early)).await.unwrap();
    refused_and_untouched(&e, &early, 1).await;

    let (user, _) = seed(&e.admin).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    running_erasure(&e, &user).await;
    let erased = e.lifecycle.erase_user_computers(&user).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (1, 0));
}

#[tokio::test]
async fn another_users_running_request_is_no_proof_for_this_user() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (a, _) = seed(&e.admin).await;
    let (b, _) = seed(&e.admin).await;
    running_erasure(&e, &b).await;
    e.lifecycle.ensure_running(&shared(&a)).await.unwrap();

    refused_and_untouched(&e, &a, 1).await;
}

#[tokio::test]
async fn an_isolated_vm_cannot_be_erased_once_its_agent_row_is_gone() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };

    let (user, agent) = seed(&e.admin).await;
    save_isolated(&e, &user, &agent).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    running_erasure(&e, &user).await;
    let erased = e.lifecycle.erase_user_computers(&user).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (2, 0));

    let (user, agent) = seed(&e.admin).await;
    save_isolated(&e, &user, &agent).await;
    let shared_vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let own_vm = e
        .lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    running_erasure(&e, &user).await;
    delete_agent_row(&e, &user, &agent).await;
    let before = e.driver.count("destroy");

    let outcome = e.lifecycle.erase_user_computers(&user).await;

    let err = outcome.expect_err("an isolated VM of a purged agent must not be erasable");
    assert_eq!(err.code(), Code::Internal, "{err:?}");
    let left = e.store.list_user_vms(&user).await.unwrap();
    assert!(
        left.iter().any(|r| r.id == own_vm.id),
        "the isolated row stays"
    );
    assert!(
        e.driver.count("destroy") - before <= 1,
        "the isolated VM's driver destroy must not have run"
    );
    assert!(
        !e.driver
            .calls()
            .iter()
            .any(|c| c.op == "destroy" && c.vm_id == own_vm.id),
        "no host file of the isolated VM was removed"
    );
    let shared_left = left.iter().any(|r| r.id == shared_vm.id);
    let shared_gone = deleted_events(&e.admin, &user, &shared_vm.id).await.len() == 1;
    assert_ne!(shared_left, shared_gone);
}

async fn delete_agent_row(e: &Env, user: &str, agent: &str) {
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM registry.agent WHERE id = $1::text AND owner_id = $2::text")
        .bind(agent)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn erasure_count(e: &Env, user: &str) -> i32 {
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE computer_owner")
        .execute(&mut *tx)
        .await
        .unwrap();
    let (n,): (i32,) = sqlx::query_as("SELECT computer.erasure_count($1::text)")
        .bind(user)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    n
}

#[tokio::test]
async fn erasure_count_is_the_users_vm_rows_and_zero_after_the_erase() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    assert_eq!(erasure_count(&e, &user).await, 0);

    save_isolated(&e, &user, &agent).await;
    e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    e.lifecycle.ensure_running(&shared(&other)).await.unwrap();
    assert_eq!(erasure_count(&e, &user).await, 2);
    assert_eq!(erasure_count(&e, &other).await, 1);

    running_erasure(&e, &user).await;
    let erased = e.lifecycle.erase_user_computers(&user).await.unwrap();
    assert_eq!((erased.destroyed, erased.remaining), (2, 0));
    assert_eq!(erasure_count(&e, &user).await, 0);
    assert_eq!(
        erasure_count(&e, &other).await,
        1,
        "another user's VM stays counted"
    );
}

#[tokio::test]
async fn erasure_count_is_refused_to_computer_service() {
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE computer_service")
        .execute(&mut *tx)
        .await
        .unwrap();
    let err = sqlx::query_as::<_, (i32,)>("SELECT computer.erasure_count($1::text)")
        .bind(&user)
        .fetch_one(&mut *tx)
        .await
        .expect_err("computer_service must not count VMs by user id");
    assert!(err.to_string().contains("permission denied"), "{err}");
}
