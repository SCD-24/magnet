#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::Value;

use super::budget::abandoned;
use super::store::{
    ApprovedPackage, DebEntry, LocalDeb, Offer, OfferResult, OfferStatus, PackageSource,
    PackageStore,
};
use crate::clock::{Clock, SystemClock};
use crate::store::StoreError;

pub type RecordedEvent = (String, String, String, Value);

#[derive(Default)]
struct Inner {
    approved: Vec<(String, ApprovedPackage)>,
    offers: Vec<Offer>,
    events: Vec<RecordedEvent>,
    auto_reinstall: HashMap<String, bool>,
}

impl Inner {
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
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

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

    pub fn drop_vm_offers(&self, vm_id: &str) {
        self.inner
            .lock()
            .unwrap()
            .offers
            .retain(|o| o.vm_id != vm_id);
    }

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
                source: PackageSource::Apt,
                deb: None,
            };
            g.approved.push((user_id.to_owned(), row));
        }
        Ok(())
    }

    async fn approve_deb(
        &self,
        user_id: &str,
        agent_id: &str,
        entry: &DebEntry,
    ) -> Result<(), StoreError> {
        let row = ApprovedPackage {
            package: entry.package.clone(),
            approved_by_agent: agent_id.to_owned(),
            approved_at: self.now(),
            source: PackageSource::Deb,
            deb: Some(LocalDeb {
                path: entry.path.clone(),
                sha256: entry.sha256.clone(),
                version: entry.version.clone(),
            }),
        };
        let mut g = self.inner.lock().unwrap();
        g.approved
            .retain(|(u, p)| !(u == user_id && p.package == entry.package));
        g.approved.push((user_id.to_owned(), row));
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
            id: ulid::Ulid::generate().to_string(),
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

    async fn auto_reinstall(&self, user_id: &str) -> Result<bool, StoreError> {
        let g = self.inner.lock().unwrap();
        Ok(g.auto_reinstall.get(user_id).copied().unwrap_or(true))
    }

    async fn set_auto_reinstall(&self, user_id: &str, on: bool) -> Result<(), StoreError> {
        let mut g = self.inner.lock().unwrap();
        g.auto_reinstall.insert(user_id.to_owned(), on);
        Ok(())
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
#[path = "mem_tests.rs"]
mod tests;
