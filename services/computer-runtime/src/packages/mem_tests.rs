//! Tests of `mem.rs`: the in-memory package store.

use serde_json::json;

use super::*;

fn names(p: &[&str]) -> Vec<String> {
    p.iter().map(|s| (*s).to_owned()).collect()
}

#[tokio::test]
async fn approve_is_per_user_and_keeps_the_first_approval() {
    let s = PackagesMem::new();
    s.approve("u1", "a1", &names(&["htop", "jq"]))
        .await
        .unwrap();
    s.approve("u1", "a2", &names(&["htop"])).await.unwrap();
    s.approve("u2", "a3", &names(&["htop"])).await.unwrap();
    let rows = s.approved("u1").await.unwrap();
    assert_eq!(
        rows.iter().map(|r| r.package.as_str()).collect::<Vec<_>>(),
        ["htop", "jq"]
    );
    assert_eq!(rows[0].approved_by_agent, "a1");
    assert_eq!(s.approved("u2").await.unwrap().len(), 1);
}

#[tokio::test]
async fn forget_reports_whether_a_row_was_removed() {
    let s = PackagesMem::new();
    s.approve("u1", "a1", &names(&["htop"])).await.unwrap();
    assert!(!s.forget("u2", "htop").await.unwrap());
    assert!(s.forget("u1", "htop").await.unwrap());
    assert!(!s.forget("u1", "htop").await.unwrap());
}

#[tokio::test]
async fn auto_reinstall_defaults_on_and_is_per_user() {
    let s = PackagesMem::new();
    assert!(s.auto_reinstall("u1").await.unwrap());
    s.set_auto_reinstall("u1", false).await.unwrap();
    assert!(!s.auto_reinstall("u1").await.unwrap());
    assert!(s.auto_reinstall("u2").await.unwrap());
    s.set_auto_reinstall("u1", true).await.unwrap();
    assert!(s.auto_reinstall("u1").await.unwrap());
}

#[tokio::test]
async fn one_open_offer_per_vm_and_it_only_moves_forward() {
    let s = PackagesMem::new();
    let offer = s
        .open_offer("u1", "vm1", &names(&["htop"]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(offer.status, OfferStatus::Pending);
    assert!(s
        .open_offer("u1", "vm1", &names(&["jq"]))
        .await
        .unwrap()
        .is_none());
    let started = s.start_offer("u1", &offer.id).await.unwrap().unwrap();
    assert_eq!(started.status, OfferStatus::Installing);
    assert!(started.answered_at.is_some());
    assert!(s.start_offer("u1", &offer.id).await.unwrap().is_none());
    assert!(s
        .open_offer("u1", "vm1", &names(&["jq"]))
        .await
        .unwrap()
        .is_none());
    let result = OfferResult {
        installed: names(&["htop"]),
        failed: vec![],
    };
    assert!(s.finish_offer("u1", &offer.id, &result).await.unwrap());
    assert!(!s.finish_offer("u1", &offer.id, &result).await.unwrap());
    let done = s.offer_for_vm("u1", "vm1").await.unwrap().unwrap();
    assert_eq!(
        (done.status, done.result),
        (OfferStatus::Done, Some(result))
    );
    assert!(s
        .open_offer("u1", "vm1", &names(&["jq"]))
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn an_installing_offer_past_its_bound_is_finished_as_interrupted() {
    let clock = Arc::new(crate::clock::FakeClock::new(1_000));
    let s = PackagesMem::with_clock(clock.clone());
    let offered = names(&["htop", "jq"]);
    let offer = s.open_offer("u1", "vm1", &offered).await.unwrap().unwrap();
    s.start_offer("u1", &offer.id).await.unwrap().unwrap();
    clock.advance(super::super::abandon_after_secs(offered.len()));
    let live = s.offer_for_vm("u1", "vm1").await.unwrap().unwrap();
    assert_eq!(
        live.status,
        OfferStatus::Installing,
        "not past the bound yet"
    );
    clock.advance(1);
    let done = s.offer_for_vm("u1", "vm1").await.unwrap().unwrap();
    let interrupted = |p: &str| crate::packages::FailedPackage {
        package: p.into(),
        reason: super::super::REASON_INTERRUPTED.into(),
    };
    let failed = vec![interrupted("htop"), interrupted("jq")];
    assert_eq!(
        (done.status, done.result.unwrap().failed),
        (OfferStatus::Done, failed)
    );
    assert!(!s
        .finish_offer("u1", &offer.id, &OfferResult::default())
        .await
        .unwrap());
}

#[tokio::test]
async fn opening_an_offer_finishes_an_abandoned_one_first() {
    let clock = Arc::new(crate::clock::FakeClock::new(1_000));
    let s = PackagesMem::with_clock(clock.clone());
    let offer = s
        .open_offer("u1", "vm1", &names(&["htop"]))
        .await
        .unwrap()
        .unwrap();
    s.start_offer("u1", &offer.id).await.unwrap().unwrap();
    clock.advance(super::super::abandon_after_secs(1) + 1);
    let next = s.open_offer("u1", "vm1", &names(&["jq"])).await.unwrap();
    assert!(
        next.is_some(),
        "the abandoned offer no longer blocks the VM"
    );
    assert_eq!(s.inner.lock().unwrap().offers[0].status, OfferStatus::Done);
}

#[tokio::test]
async fn offers_are_tenant_scoped_and_dropped_with_their_vm() {
    let s = PackagesMem::new();
    let offer = s
        .open_offer("u1", "vm1", &names(&["htop"]))
        .await
        .unwrap()
        .unwrap();
    assert!(s.offer_for_vm("u2", "vm1").await.unwrap().is_none());
    assert!(s.start_offer("u2", &offer.id).await.unwrap().is_none());
    s.drop_vm_offers("vm1");
    assert!(s.offer_for_vm("u1", "vm1").await.unwrap().is_none());
}

#[tokio::test]
async fn events_are_recorded_in_order() {
    let s = PackagesMem::new();
    s.append_event(
        "u1",
        "vm1",
        crate::packages::EVENT_OFFER_OPENED,
        &json!({"n": 1}),
    )
    .await
    .unwrap();
    assert_eq!(s.events().len(), 1);
    assert_eq!(s.events()[0].2, "computer.package_offer_opened");
}

#[test]
fn offer_result_round_trips_through_json() {
    let r = OfferResult {
        installed: names(&["jq"]),
        failed: vec![crate::packages::FailedPackage {
            package: "htop".into(),
            reason: "not found".into(),
        }],
    };
    assert_eq!(OfferResult::from_json(&r.to_json()), Some(r));
    assert_eq!(OfferResult::from_json(&json!({"installed": 3})), None);
}
