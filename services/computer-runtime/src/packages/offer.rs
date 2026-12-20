use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use super::budget::BUSY_BASE_DELAY_S;
use super::settle::{OfferGate, OfferHold};
use super::store::{Offer, PackageSource, PackageStore, EVENT_OFFER_OPENED};
use crate::api::packages::reinstall::{activity_interval, Reinstaller};
use crate::clock::Clock;
use crate::desktop::{PackageDriver, MAX_PACKAGES_PER_CALL};
use crate::machine::VmState;
use crate::store::{VmRow, VmStore};

const SETTLE_POLL: Duration = Duration::from_secs(1);
const SETTLE_LOOKS: u32 = 300;
const BUSY_BASE_DELAY: Duration = Duration::from_secs(BUSY_BASE_DELAY_S);

pub(crate) struct OfferCheck {
    pub(crate) vms: Arc<dyn VmStore>,
    pub(crate) packages: Arc<dyn PackageStore>,
    pub(crate) driver: Arc<dyn PackageDriver>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) pause_after: i64,
    pub(crate) row: VmRow,
}

impl OfferCheck {
    pub(crate) fn spawn(self, gate: &OfferGate) {
        let Some(held) = gate.hold(&self.row.id) else {
            tracing::debug!(vm_id = %self.row.id, "package check already running");
            return;
        };
        tokio::spawn(async move {
            self.run(held).await;
        });
    }

    async fn run(&self, held: OfferHold) {
        let vm_id = &self.row.id;
        if !self.settled_running().await {
            tracing::debug!(vm_id = %vm_id, "vm not running: no package check");
            return;
        }
        let (names, debs) = match self.packages.approved(&self.row.user_id).await {
            Ok(rows) => {
                let debs: HashSet<String> = rows
                    .iter()
                    .filter(|r| r.source == PackageSource::Deb)
                    .map(|r| r.package.clone())
                    .collect();
                let names: Vec<String> = rows.into_iter().map(|r| r.package).collect();
                (names, debs)
            }
            Err(e) => {
                tracing::warn!(vm_id = %vm_id, error = %e, "approved packages unreadable");
                return;
            }
        };
        if names.is_empty() {
            return;
        }
        if let Some(missing) = self.missing(&names).await.filter(|m| !m.is_empty()) {
            let has_deb = missing.iter().any(|m| debs.contains(m));
            self.act_on(&missing, has_deb, held).await;
        }
    }

    async fn act_on(&self, missing: &[String], has_deb: bool, held: OfferHold) {
        if !has_deb && self.auto().await {
            self.reinstall(missing, held).await;
        } else if let Some(offer) = self.open(missing).await {
            self.record_opened(&offer, false).await;
        }
    }

    async fn auto(&self) -> bool {
        match self.packages.auto_reinstall(&self.row.user_id).await {
            Ok(on) => on,
            Err(e) => {
                tracing::warn!(vm_id = %self.row.id, error = %e, "auto reinstall switch unreadable: offering");
                false
            }
        }
    }

    async fn reinstall(&self, missing: &[String], held: OfferHold) {
        let Some(offer) = self.open(missing).await else {
            return;
        };
        let started = self.start(&offer).await;
        self.record_opened(&offer, started.is_some()).await;
        let Some(started) = started else {
            return;
        };
        let job = Reinstaller::running(
            self.packages.clone(),
            self.driver.clone(),
            self.vms.clone(),
            self.clock.clone(),
            self.row.clone(),
            started,
            missing.to_vec(),
        );
        job.with_activity(activity_interval(self.pause_after))
            .holding(held)
            .spawn(BUSY_BASE_DELAY);
    }

    async fn start(&self, offer: &Offer) -> Option<Offer> {
        let vm_id = &self.row.id;
        match self
            .packages
            .start_offer(&self.row.user_id, &offer.id)
            .await
        {
            Ok(None) => tracing::debug!(vm_id = %vm_id, "package offer no longer pending"),
            Err(e) => tracing::warn!(vm_id = %vm_id, error = %e, "auto reinstall not started"),
            Ok(started) => return started,
        }
        None
    }

    async fn settled_running(&self) -> bool {
        for _ in 0..SETTLE_LOOKS {
            match self.vms.get_by_id(&self.row.user_id, &self.row.id).await {
                Ok(Some(row)) if row.pending.is_none() => return row.state == VmState::Running,
                Ok(Some(_)) => tokio::time::sleep(SETTLE_POLL).await,
                Ok(None) | Err(_) => return false,
            }
        }
        false
    }

    async fn missing(&self, names: &[String]) -> Option<Vec<String>> {
        let spec = self.row.spec();
        let mut missing = Vec::new();
        for chunk in names.chunks(MAX_PACKAGES_PER_CALL) {
            match self.driver.check_packages(&spec, chunk).await {
                Ok(check) => missing.extend(check.missing),
                Err(e) => {
                    tracing::debug!(vm_id = %spec.id, error = %e, "package check failed");
                    return None;
                }
            }
        }
        Some(missing)
    }

    async fn open(&self, missing: &[String]) -> Option<Offer> {
        let (user_id, vm_id) = (&self.row.user_id, &self.row.id);
        match self.packages.open_offer(user_id, vm_id, missing).await {
            Ok(Some(offer)) => Some(offer),
            Ok(None) => {
                tracing::debug!(vm_id = %vm_id, "a package offer is already open");
                None
            }
            Err(e) => {
                tracing::warn!(vm_id = %vm_id, error = %e, "package offer not opened");
                None
            }
        }
    }

    async fn record_opened(&self, offer: &Offer, auto: bool) {
        let (user_id, vm_id) = (&self.row.user_id, &self.row.id);
        let mut payload =
            json!({ "vm_id": vm_id, "offer_id": offer.id, "packages": offer.packages });
        if auto {
            payload["auto"] = json!(true);
        }
        let appended = self
            .packages
            .append_event(user_id, vm_id, EVENT_OFFER_OPENED, &payload)
            .await;
        if let Err(e) = appended {
            tracing::warn!(vm_id = %vm_id, error = %e, "package offer event not recorded");
        }
    }
}

#[cfg(test)]
#[path = "offer_tests.rs"]
mod tests;
