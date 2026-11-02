//! In-memory [`PackageStore`] for unit tests. Mirrors the Postgres rules: approvals keyed by
//! `(user, package)`, one open offer per VM, offers that only move forward.
//!
//! `MemStore::delete_vm` does not call [`PackagesMem::drop_vm_offers`]: the two stores are
//! separate, so a test that deletes a VM drops its offers itself (Postgres cascades).

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::Value;

use super::budget::abandoned;
use super::store::{ApprovedPackage, Offer, OfferResult, OfferStatus, PackageStore};
use crate::clock::{Clock, SystemClock};
use crate::store::StoreError;

/// A recorded event: `(user_id, vm_id, type, payload)`.
pub type RecordedEvent = (String, String, String, Value);

#[derive(Default)]
struct Inner {
    /// `(user_id, row)` in approval order.
    approved: Vec<(String, ApprovedPackage)>,
    offers: Vec<Offer>,
    events: Vec<RecordedEvent>,
}

impl Inner {
    /// Finishes the user's installing offers of `vm_id` that were abandoned by `now`.
    fn settle_abandoned(&mut self, user_id: &str, vm_id: &str, now: i64) {
        let own = self
            .offers
            .iter_mut()
            .filter(|o| o.user_id == user_id && o.vm_id == vm_id);
        for offer in own {
            if let Some(result) = abandoned(offer, now) {
                offer.status = OfferStatus::Done;
                offer.result = Some(result);
            }
        }
    }
}

/// A process-local package store; its timestamps come from its clock.
pub struct PackagesMem {
    inner: Mutex<Inner>,
    clock: Arc<dyn Clock>,
}

impl Default for PackagesMem {
    fn default() -> Self {
        Self::with_clock(Arc::new(SystemClock))
    }
}

impl PackagesMem {
    /// An empty store on the wall clock.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// An empty store whose timestamps come from `clock`.
    #[must_use]
    pub fn with_clock(clock: Arc<dyn Clock>) -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            clock,
        }
    }

    fn now(&self) -> i64 {
        self.clock.now_secs()
    }

    /// Drops every offer of `vm_id`, as the foreign-key cascade does when the VM row is deleted.
    pub fn drop_vm_offers(&self, vm_id: &str) {
        self.inner
            .lock()
            .unwrap()
            .offers
            .retain(|o| o.vm_id != vm_id);
    }

    /// Every event appended so far, in order.
    #[must_use]
    pub fn events(&self) -> Vec<RecordedEvent> {
        self.inner.lock().unwrap().events.clone()
    }
}

#[async_trait]
impl PackageStore for PackagesMem {
    async fn approve(
        &self,
        user_id: &str,
        agent_id: &str,
        packages: &[String],
    ) -> Result<(), StoreError> {
        let mut g = self.inner.lock().unwrap();
        for package in packages {
            if g.approved
                .iter()
                .any(|(u, p)| u == user_id && &p.package == package)
            {
                continue;
            }
            let row = ApprovedPackage {
                package: package.clone(),
                approved_by_agent: agent_id.to_owned(),
                approved_at: self.now(),
            };
            g.approved.push((user_id.to_owned(), row));
        }
        Ok(())
    }

    async fn approved(&self, user_id: &str) -> Result<Vec<ApprovedPackage>, StoreError> {
        let g = self.inner.lock().unwrap();
        Ok(g.approved
            .iter()
            .filter(|(u, _)| u == user_id)
            .map(|(_, p)| p.clone())
            .collect())
    }

    async fn forget(&self, user_id: &str, package: &str) -> Result<bool, StoreError> {
        let mut g = self.inner.lock().unwrap();
        let before = g.approved.len();
        g.approved
            .retain(|(u, p)| !(u == user_id && p.package == package));
        Ok(g.approved.len() < before)
    }

    async fn open_offer(
        &self,
        user_id: &str,
        vm_id: &str,
        packages: &[String],
    ) -> Result<Option<Offer>, StoreError> {
        let mut g = self.inner.lock().unwrap();
        g.settle_abandoned(user_id, vm_id, self.now());
        let open = |o: &Offer| o.vm_id == vm_id && o.status != OfferStatus::Done;
        if g.offers.iter().any(open) {
            return Ok(None);
        }
        let offer = Offer {
            id: ulid::Ulid::new().to_string(),
            user_id: user_id.to_owned(),
            vm_id: vm_id.to_owned(),
            packages: packages.to_vec(),
            status: OfferStatus::Pending,
            created_at: self.now(),
            answered_at: None,
            result: None,
        };
        g.offers.push(offer.clone());
        Ok(Some(offer))
    }

    async fn offer_for_vm(&self, user_id: &str, vm_id: &str) -> Result<Option<Offer>, StoreError> {
        let mut g = self.inner.lock().unwrap();
        g.settle_abandoned(user_id, vm_id, self.now());
        Ok(g.offers
            .iter()
            .rev()
            .find(|o| o.user_id == user_id && o.vm_id == vm_id)
            .cloned())
    }

    async fn start_offer(
        &self,
        user_id: &str,
        offer_id: &str,
    ) -> Result<Option<Offer>, StoreError> {
        let mut g = self.inner.lock().unwrap();
        let found = g
            .offers
            .iter_mut()
            .find(|o| o.user_id == user_id && o.id == offer_id && o.status == OfferStatus::Pending);
        Ok(found.map(|o| {
            o.status = OfferStatus::Installing;
            o.answered_at = Some(self.now());
            o.clone()
        }))
    }

    async fn finish_offer(
        &self,
        user_id: &str,
        offer_id: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError> {
        let mut g = self.inner.lock().unwrap();
        let found = g.offers.iter_mut().find(|o| {
            o.user_id == user_id && o.id == offer_id && o.status == OfferStatus::Installing
        });
        Ok(found.is_some_and(|o| {
            o.status = OfferStatus::Done;
            o.result = Some(result.clone());
            true
        }))
    }

    async fn append_event(
        &self,
        user_id: &str,
        vm_id: &str,
        event_type: &str,
        payload: &Value,
    ) -> Result<(), StoreError> {
        self.inner.lock().unwrap().events.push((
            user_id.to_owned(),
            vm_id.to_owned(),
            event_type.to_owned(),
            payload.clone(),
        ));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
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
}
