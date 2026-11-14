//! Wakes against Postgres (migrations 0154, 0155): the shared store behaviour, the
//! `computer.wake_fired` event and its contract payload, tenant isolation, the cross-tenant sweep
//! listing, and a Stop read through `computer.task_is_cancelled`.

use computer_runtime::config::WakeLimits;
use computer_runtime::store::VmRow;
use computer_runtime::wake::{FiredReason, FiredWake, Registered, WakeStore, WAKE_FIRED_EVENT};

use crate::common::pg::{env, read_events, seed, ulid, vms_undisturbed, Env};
use crate::common::shared;
use crate::common::wake::{behaves_as_a_wake_store, wake, NOW};
use crate::programs::add_task;

/// A seeded user's RUNNING shared VM; returns `(user, agent, vm)`.
async fn running(e: &Env) -> (String, String, VmRow) {
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    (user, agent, vm)
}

/// The `computer.wake_fired` payloads of `user` naming `vm_id`.
async fn fired_payloads(e: &Env, user: &str, vm_id: &str) -> Vec<(serde_json::Value,)> {
    read_events(
        &e.admin,
        user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.wake_fired' \
         AND source = 'computer-runtime' AND trust = 'system' AND payload->>'vmId' = $1",
        vm_id,
    )
    .await
}

#[tokio::test]
async fn the_postgres_store_behaves_as_a_wake_store() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    behaves_as_a_wake_store(&e.store, &vm, (&agent, &ulid()), &ulid()).await;
    assert_eq!(fired_payloads(&e, &user, &vm.id).await.len(), 2);
}

#[tokio::test]
async fn a_fired_wake_appends_one_event_with_the_contract_payload() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let row = wake(&vm, &agent, &ulid(), true, i64::from(i32::MAX));
    let limits = WakeLimits::default();
    let stored = e.store.register_wake(&row, &limits).await.unwrap();
    assert_eq!(stored, Registered::Stored);
    let fire = || {
        e.store
            .fire_wake(&user, &row.id, FiredReason::Condition, NOW)
    };
    assert!(fire().await.unwrap());
    assert!(!fire().await.unwrap(), "fires once");
    let expected = FiredWake {
        wake: row.clone(),
        reason: FiredReason::Condition,
        fired_at: NOW,
    };
    assert_eq!(
        fired_payloads(&e, &user, &vm.id).await,
        [(expected.payload(),)]
    );
    assert_eq!(WAKE_FIRED_EVENT, "computer.wake_fired");
}

#[tokio::test]
async fn another_tenant_can_neither_list_cancel_nor_fire_the_wakes() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let row = wake(&vm, &agent, &ulid(), false, i64::from(i32::MAX));
    let limits = WakeLimits::default();
    e.store.register_wake(&row, &limits).await.unwrap();
    let (stranger, _) = seed(&e.admin).await;
    assert_eq!(e.store.pending_wakes(&stranger, None).await.unwrap(), []);
    assert!(!e
        .store
        .cancel_wake(&stranger, &row.id, None, NOW)
        .await
        .unwrap());
    let fired = e
        .store
        .fire_wake(&stranger, &row.id, FiredReason::Condition, NOW);
    assert!(!fired.await.unwrap());
    assert_eq!(e.store.pending_wakes(&user, None).await.unwrap(), [row]);
}

#[tokio::test]
async fn the_sweep_listing_reads_pending_wakes_across_tenants_in_deadline_pages() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (_, a, vm_a) = running(&e).await;
    let (_, b, vm_b) = running(&e).await;
    // Deadlines below any real one, so these two lead the listing.
    let first = wake(&vm_a, &a, &ulid(), false, i64::MIN + 1);
    let second = wake(&vm_b, &b, &ulid(), true, i64::MIN + 2);
    let limits = WakeLimits::default();
    for row in [&first, &second] {
        e.store.register_wake(row, &limits).await.unwrap();
    }
    let page = e.store.list_pending(i64::MIN, "", 1).await.unwrap();
    assert_eq!(page.iter().map(|w| &w.id).collect::<Vec<_>>(), [&first.id]);
    let next = e
        .store
        .list_pending(page[0].deadline_at, &page[0].id, 1)
        .await;
    let next = next.unwrap();
    assert_eq!(
        (next[0].id.as_str(), next[0].user_id.as_str()),
        (second.id.as_str(), vm_b.user_id.as_str())
    );
    for (row, vm) in [(&first, &vm_a), (&second, &vm_b)] {
        e.store
            .cancel_wake(&vm.user_id, &row.id, None, NOW)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn a_stop_of_the_registering_task_cancels_its_wakes_only() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let stopped = add_task(&e.admin, &user, &agent, "cancelled").await;
    let done = add_task(&e.admin, &user, &agent, "done").await;
    let limits = WakeLimits::default();
    let (of_stopped, of_done) = (
        wake(&vm, &agent, &stopped, false, 1),
        wake(&vm, &agent, &done, false, 2),
    );
    for row in [&of_stopped, &of_done] {
        e.store.register_wake(row, &limits).await.unwrap();
    }
    assert_eq!(
        e.store.cancel_stopped_task_wakes(&user, NOW).await.unwrap(),
        1
    );
    assert_eq!(
        e.store.pending_wakes(&user, None).await.unwrap(),
        std::slice::from_ref(&of_done)
    );
    let (stranger, _) = seed(&e.admin).await;
    assert_eq!(
        e.store
            .cancel_stopped_task_wakes(&stranger, NOW)
            .await
            .unwrap(),
        0
    );
    assert!(
        fired_payloads(&e, &user, &vm.id).await.is_empty(),
        "no event"
    );
    e.store
        .cancel_wake(&user, &of_done.id, None, NOW)
        .await
        .unwrap();
}
