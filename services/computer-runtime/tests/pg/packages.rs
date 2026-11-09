//! Approved packages and reinstall offers against Postgres: per-user isolation, one open offer
//! per VM, abandoned installs finished lazily, the cascade on VM delete and the name CHECK.

use computer_runtime::clock::Clock;
use computer_runtime::machine::DeleteReason;
use computer_runtime::packages::{
    abandon_after_secs, FailedPackage, OfferResult, OfferStatus, PackageStore, EVENT_OFFER_OPENED,
    REASON_INTERRUPTED,
};
use computer_runtime::settings::Change;
use computer_runtime::store::VmStore;
use serde_json::json;
use sqlx::PgPool;

use crate::common::isolated;
use crate::common::pg::{env, read_events, seed, vms_undisturbed, Env};

#[path = "packages_deb.rs"]
mod packages_deb;

fn names(p: &[&str]) -> Vec<String> {
    p.iter().map(|s| (*s).to_owned()).collect()
}

/// A running isolated VM for a freshly seeded user; returns `(user, agent, vm_id)`.
async fn seeded_vm(e: &Env) -> (String, String, String) {
    let (user, agent) = seed(&e.admin).await;
    let change = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(&user, &agent, &change)
        .await
        .unwrap();
    let vm = e
        .lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    (user, agent, vm.id)
}

#[tokio::test]
async fn approve_upserts_keeping_the_first_approval_and_forget_removes_it() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let other_agent = crate::common::pg::ulid();

    e.store
        .approve(&user, &agent, &names(&["htop", "jq"]))
        .await
        .unwrap();
    let first = e.store.approved(&user).await.unwrap();
    e.store
        .approve(&user, &other_agent, &names(&["htop", "jq"]))
        .await
        .unwrap();
    assert_eq!(e.store.approved(&user).await.unwrap(), first);

    let mut got: Vec<_> = first.iter().map(|r| r.package.as_str()).collect();
    got.sort_unstable();
    assert_eq!(got, ["htop", "jq"]);
    assert!(first.iter().all(|r| r.approved_by_agent == agent));

    assert!(e.store.forget(&user, "htop").await.unwrap());
    assert!(!e.store.forget(&user, "htop").await.unwrap());
    assert_eq!(e.store.approved(&user).await.unwrap().len(), 1);
}

#[tokio::test]
async fn approvals_are_invisible_to_other_users() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    e.store
        .approve(&user, &agent, &names(&["htop"]))
        .await
        .unwrap();

    assert_eq!(e.store.approved(&other).await.unwrap(), Vec::new());
    assert!(!e.store.forget(&other, "htop").await.unwrap());
    assert_eq!(e.store.approved(&user).await.unwrap().len(), 1);
}

#[tokio::test]
async fn auto_reinstall_defaults_on_round_trips_and_is_per_user() {
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    assert!(e.store.auto_reinstall(&user).await.unwrap());

    e.store.set_auto_reinstall(&user, false).await.unwrap();
    assert!(!e.store.auto_reinstall(&user).await.unwrap());
    assert!(e.store.auto_reinstall(&other).await.unwrap());

    e.store.set_auto_reinstall(&user, true).await.unwrap();
    assert!(e.store.auto_reinstall(&user).await.unwrap());
}

#[tokio::test]
async fn a_bad_package_name_is_rejected_and_stores_nothing() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    for bad in ["", "a", "-x", "Htop", "bad name", "x;rm"] {
        let res = e.store.approve(&user, &agent, &names(&["jq", bad])).await;
        assert!(res.is_err(), "{bad:?} must be rejected");
    }
    assert_eq!(e.store.approved(&user).await.unwrap(), Vec::new());
}

#[tokio::test]
async fn an_offer_runs_pending_installing_done_and_only_once() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _, vm) = seeded_vm(&e).await;

    assert!(e.store.offer_for_vm(&user, &vm).await.unwrap().is_none());
    let offer = e
        .store
        .open_offer(&user, &vm, &names(&["htop", "jq"]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (offer.status, offer.packages.clone()),
        (OfferStatus::Pending, names(&["htop", "jq"]))
    );
    assert!(offer.answered_at.is_none() && offer.result.is_none());
    assert!(e
        .store
        .open_offer(&user, &vm, &names(&["curl"]))
        .await
        .unwrap()
        .is_none());

    let started = e
        .store
        .start_offer(&user, &offer.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started.status, OfferStatus::Installing);
    assert!(started.answered_at.is_some());
    assert!(e
        .store
        .start_offer(&user, &offer.id)
        .await
        .unwrap()
        .is_none());
    assert!(e
        .store
        .open_offer(&user, &vm, &names(&["curl"]))
        .await
        .unwrap()
        .is_none());

    let result = OfferResult {
        installed: names(&["htop"]),
        failed: vec![FailedPackage {
            package: "jq".into(),
            reason: "no candidate".into(),
        }],
    };
    assert!(e
        .store
        .finish_offer(&user, &offer.id, &result)
        .await
        .unwrap());
    assert!(!e
        .store
        .finish_offer(&user, &offer.id, &result)
        .await
        .unwrap());
    let done = e.store.offer_for_vm(&user, &vm).await.unwrap().unwrap();
    assert_eq!(
        (done.status, done.result),
        (OfferStatus::Done, Some(result))
    );

    // Once done, a new offer may open and becomes the latest.
    let next = e
        .store
        .open_offer(&user, &vm, &names(&["curl"]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        e.store.offer_for_vm(&user, &vm).await.unwrap().unwrap().id,
        next.id
    );
}

/// Moves the answer of `offer` `secs` seconds into the past, as `user` (row-level security).
async fn backdate_answer(admin: &PgPool, user: &str, offer: &str, secs: i64) {
    let mut tx = admin.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE computer.package_offer SET answered_at = answered_at - $2 * interval '1 second' \
         WHERE id = $1::text",
    )
    .bind(offer)
    .bind(secs)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn an_installing_offer_past_its_bound_is_finished_as_interrupted() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _, vm) = seeded_vm(&e).await;
    let offered = names(&["htop", "jq"]);
    let offer = e.store.open_offer(&user, &vm, &offered).await.unwrap();
    let offer = offer.unwrap();
    e.store
        .start_offer(&user, &offer.id)
        .await
        .unwrap()
        .unwrap();
    let bound = abandon_after_secs(offered.len());
    backdate_answer(&e.admin, &user, &offer.id, bound - 60).await;
    let live = e.store.offer_for_vm(&user, &vm).await.unwrap().unwrap();
    assert_eq!(
        live.status,
        OfferStatus::Installing,
        "not past the bound yet"
    );

    backdate_answer(&e.admin, &user, &offer.id, 120).await;
    let done = e.store.offer_for_vm(&user, &vm).await.unwrap().unwrap();
    let interrupted = |p: &str| FailedPackage {
        package: p.into(),
        reason: REASON_INTERRUPTED.into(),
    };
    let failed = vec![interrupted("htop"), interrupted("jq")];
    assert_eq!(
        (done.status, done.result.unwrap().failed),
        (OfferStatus::Done, failed)
    );
}

#[tokio::test]
async fn opening_an_offer_finishes_an_abandoned_one_first() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _, vm) = seeded_vm(&e).await;
    let offer = e.store.open_offer(&user, &vm, &names(&["htop"])).await;
    let offer = offer.unwrap().unwrap();
    e.store
        .start_offer(&user, &offer.id)
        .await
        .unwrap()
        .unwrap();
    backdate_answer(&e.admin, &user, &offer.id, abandon_after_secs(1) + 60).await;

    let next = e
        .store
        .open_offer(&user, &vm, &names(&["jq"]))
        .await
        .unwrap();
    assert!(
        next.is_some(),
        "the abandoned offer no longer blocks the VM"
    );
}

#[tokio::test]
async fn offers_are_invisible_and_unanswerable_to_other_users() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _, vm) = seeded_vm(&e).await;
    let (other, _) = seed(&e.admin).await;
    let offer = e
        .store
        .open_offer(&user, &vm, &names(&["htop"]))
        .await
        .unwrap()
        .unwrap();

    assert!(e.store.offer_for_vm(&other, &vm).await.unwrap().is_none());
    assert!(e
        .store
        .start_offer(&other, &offer.id)
        .await
        .unwrap()
        .is_none());
    assert!(!e
        .store
        .finish_offer(&other, &offer.id, &OfferResult::default())
        .await
        .unwrap());
    assert_eq!(
        e.store
            .offer_for_vm(&user, &vm)
            .await
            .unwrap()
            .unwrap()
            .status,
        OfferStatus::Pending
    );
}

#[tokio::test]
async fn deleting_the_vm_deletes_its_offers() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = seeded_vm(&e).await;
    e.store
        .open_offer(&user, &vm, &names(&["htop"]))
        .await
        .unwrap()
        .unwrap();

    let row = e
        .store
        .get(&isolated(&user, &agent))
        .await
        .unwrap()
        .unwrap();
    let now = e.clock.now_secs();
    assert!(e
        .store
        .delete_vm(&row, DeleteReason::AgentDeleted, now)
        .await
        .unwrap());
    assert!(e.store.offer_for_vm(&user, &vm).await.unwrap().is_none());
}

#[tokio::test]
async fn events_are_appended_as_system_events_with_the_vm_id() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _, vm) = seeded_vm(&e).await;
    e.store
        .append_event(
            &user,
            &vm,
            EVENT_OFFER_OPENED,
            &json!({ "packages": ["htop"] }),
        )
        .await
        .unwrap();

    let rows: Vec<(serde_json::Value,)> = read_events(
        &e.admin,
        &user,
        "SELECT payload FROM event_log.event WHERE type = 'computer.package_offer_opened' \
         AND payload->>'vm_id' = $1 AND source = 'computer-runtime' AND trust = 'system'",
        &vm,
    )
    .await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0["packages"], json!(["htop"]));
    assert!(e
        .store
        .append_event(&user, &vm, "computer.bogus", &json!({}))
        .await
        .is_err());
}
