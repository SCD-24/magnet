//! Offers a reinstall when a VM comes up missing packages its user approved. The check runs on
//! its own task once the bring-up settled RUNNING, so it never delays or fails the bring-up.
//! With the user's `auto_reinstall` switch on, the offer is started at once and the missing
//! packages are installed without an answer; with it off, or unreadable, it installs nothing:
//! the offer waits for the user's answer. A missing local `.deb` is never reinstalled without
//! an answer, whatever the switch says (#925): root authored that file, and its maintainer
//! scripts would run as root on a VM whose root taint a Reset just cleared.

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

/// Pause between looks at a VM whose bring-up has not settled yet.
const SETTLE_POLL: Duration = Duration::from_secs(1);
/// Most looks at a VM that has not settled before the check gives up (five minutes).
const SETTLE_LOOKS: u32 = 300;
/// Wait before an automatic reinstall's first busy retry.
const BUSY_BASE_DELAY: Duration = Duration::from_secs(BUSY_BASE_DELAY_S);

/// One check after one bring-up: what it reads and calls, and the VM it is about.
pub(crate) struct OfferCheck {
    /// Where the VM's row is read, to wait for the bring-up to settle.
    pub(crate) vms: Arc<dyn VmStore>,
    /// The user's approved packages and offers.
    pub(crate) packages: Arc<dyn PackageStore>,
    /// The VM daemon's package calls.
    pub(crate) driver: Arc<dyn PackageDriver>,
    /// The time an automatic reinstall records the VM's activity at.
    pub(crate) clock: Arc<dyn Clock>,
    /// The idle pause timeout, in seconds, an automatic reinstall paces its VM activity to.
    pub(crate) pause_after: i64,
    /// The row the bring-up held.
    pub(crate) row: VmRow,
}

impl OfferCheck {
    /// Runs the check on its own task, unless one already runs for the VM. The VM's hold on
    /// `gate` lasts until the check ends, or until the automatic reinstall it starts finished.
    pub(crate) fn spawn(self, gate: &OfferGate) {
        let Some(held) = gate.hold(&self.row.id) else {
            tracing::debug!(vm_id = %self.row.id, "package check already running");
            return;
        };
        tokio::spawn(async move {
            self.run(held).await;
        });
    }

    /// Acts on the approved packages the VM is missing, once it is RUNNING; `held` is passed to
    /// an automatic reinstall, or dropped when the check ends.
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

    /// Reinstalls `missing` at once, under `held`, when the user's switch is on and none of it is
    /// a local `.deb` (`has_deb`); otherwise opens an offer that waits for the answer. The
    /// switch is not even read when a deb is missing.
    async fn act_on(&self, missing: &[String], has_deb: bool, held: OfferHold) {
        if !has_deb && self.auto().await {
            self.reinstall(missing, held).await;
        } else if let Some(offer) = self.open(missing).await {
            self.record_opened(&offer, false).await;
        }
    }

    /// The user's `auto_reinstall` switch; `false` (offer and wait) when it cannot be read.
    async fn auto(&self) -> bool {
        match self.packages.auto_reinstall(&self.row.user_id).await {
            Ok(on) => on,
            Err(e) => {
                tracing::warn!(vm_id = %self.row.id, error = %e, "auto reinstall switch unreadable: offering");
                false
            }
        }
    }

    /// Opens an offer for `missing`, starts it and spawns its reinstall on the RUNNING VM. An
    /// offer that cannot be started stays pending for the user to answer. The reinstall keeps
    /// `held` until it finished the offer.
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

    /// Moves `offer` to installing; `None`, logged, when it could not be started.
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

    /// Waits until no claim holds the VM; whether it is then RUNNING. `false` when the row is
    /// gone or unreadable, or still claimed after [`SETTLE_LOOKS`] looks.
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

    /// Which of `names` the VM is missing, checked [`MAX_PACKAGES_PER_CALL`] at a time; `None`
    /// when a check fails (the VM left RUNNING, or its daemon did not answer).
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

    /// Opens an offer for `missing`; the offer, or `None` while one is already open or when it
    /// could not be opened.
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

    /// Appends `offer`'s opened event, marked `auto: true` only when `auto`: the offer was
    /// started without an answer.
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
