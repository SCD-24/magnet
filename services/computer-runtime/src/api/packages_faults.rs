use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;

use crate::packages::{ApprovedPackage, DebEntry, Offer, OfferResult, PackageStore, PackagesMem};
use crate::store::StoreError;

#[derive(Default)]
pub(super) struct Faulty {
    pub(super) mem: Arc<PackagesMem>,
    forgets: AtomicUsize,
    finishes: AtomicUsize,
    yields: AtomicBool,
}

fn take(left: &AtomicUsize) -> Result<(), StoreError> {
    let had = left.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
    match had {
        Ok(_) => Err(StoreError::Backend("injected".into())),
        Err(_) => Ok(()),
    }
}

impl Faulty {
    pub(super) fn fail_forgets(&self, n: usize) {
        self.forgets.store(n, Ordering::SeqCst);
    }

    pub(super) fn fail_finishes(&self, n: usize) {
        self.finishes.store(n, Ordering::SeqCst);
    }

    pub(super) fn yield_on_approved(&self) {
        self.yields.store(true, Ordering::SeqCst);
    }
}

#[async_trait]
impl PackageStore for Faulty {
    async fn approve(&self, user: &str, agent: &str, names: &[String]) -> Result<(), StoreError> {
        self.mem.approve(user, agent, names).await
    }

    async fn approve_deb(
        &self,
        user: &str,
        agent: &str,
        entry: &DebEntry,
    ) -> Result<(), StoreError> {
        self.mem.approve_deb(user, agent, entry).await
    }

    async fn approved(&self, user_id: &str) -> Result<Vec<ApprovedPackage>, StoreError> {
        if self.yields.load(Ordering::SeqCst) {
            tokio::task::yield_now().await;
        }
        self.mem.approved(user_id).await
    }

    async fn forget(&self, user_id: &str, package: &str) -> Result<bool, StoreError> {
        take(&self.forgets)?;
        self.mem.forget(user_id, package).await
    }

    async fn open_offer(
        &self,
        user_id: &str,
        vm_id: &str,
        packages: &[String],
    ) -> Result<Option<Offer>, StoreError> {
        self.mem.open_offer(user_id, vm_id, packages).await
    }

    async fn offer_for_vm(&self, user_id: &str, vm_id: &str) -> Result<Option<Offer>, StoreError> {
        self.mem.offer_for_vm(user_id, vm_id).await
    }

    async fn start_offer(&self, user: &str, offer: &str) -> Result<Option<Offer>, StoreError> {
        self.mem.start_offer(user, offer).await
    }

    async fn finish_offer(
        &self,
        user_id: &str,
        offer_id: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError> {
        take(&self.finishes)?;
        self.mem.finish_offer(user_id, offer_id, result).await
    }

    async fn auto_reinstall(&self, user_id: &str) -> Result<bool, StoreError> {
        self.mem.auto_reinstall(user_id).await
    }

    async fn set_auto_reinstall(&self, user_id: &str, on: bool) -> Result<(), StoreError> {
        self.mem.set_auto_reinstall(user_id, on).await
    }

    async fn append_event(
        &self,
        user_id: &str,
        vm_id: &str,
        event_type: &str,
        payload: &Value,
    ) -> Result<(), StoreError> {
        self.mem
            .append_event(user_id, vm_id, event_type, payload)
            .await
    }
}
