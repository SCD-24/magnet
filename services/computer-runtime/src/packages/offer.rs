//! Offers a reinstall when a VM comes up missing packages its user approved. The check runs on
//! its own task once the bring-up settled RUNNING, so it never delays or fails the bring-up,
//! and it installs nothing: the offer waits for the user's answer.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;

use super::store::{PackageStore, EVENT_OFFER_OPENED};
use crate::desktop::{PackageDriver, MAX_PACKAGES_PER_CALL};
use crate::machine::VmState;
use crate::store::{VmRow, VmStore};

/// Pause between looks at a VM whose bring-up has not settled yet.
const SETTLE_POLL: Duration = Duration::from_secs(1);
/// Most looks at a VM that has not settled before the check gives up (five minutes).
const SETTLE_LOOKS: u32 = 300;

/// The VMs with an offer check in flight, so each VM has at most one at a time.
#[derive(Debug, Clone, Default)]
pub(crate) struct OfferGate(Arc<Mutex<HashSet<String>>>);

/// The gate's hold on one VM; dropping it lets the VM's next check in.
struct Held {
    gate: OfferGate,
    vm_id: String,
}

impl Drop for Held {
    fn drop(&mut self) {
        if let Ok(mut vms) = self.gate.0.lock() {
            vms.remove(&self.vm_id);
        }
    }
}

impl OfferGate {
    /// Holds `vm_id`; `None` while another check holds it.
    fn hold(&self, vm_id: &str) -> Option<Held> {
        let fresh = self.0.lock().ok()?.insert(vm_id.to_owned());
        fresh.then(|| Held {
            gate: self.clone(),
            vm_id: vm_id.to_owned(),
        })
    }
}

/// One check after one bring-up: what it reads and calls, and the VM it is about.
pub(crate) struct OfferCheck {
    /// Where the VM's row is read, to wait for the bring-up to settle.
    pub(crate) vms: Arc<dyn VmStore>,
    /// The user's approved packages and offers.
    pub(crate) packages: Arc<dyn PackageStore>,
    /// The VM daemon's package calls.
    pub(crate) driver: Arc<dyn PackageDriver>,
    /// The row the bring-up held.
    pub(crate) row: VmRow,
}

impl OfferCheck {
    /// Runs the check on its own task, unless one already runs for the VM.
    pub(crate) fn spawn(self, gate: &OfferGate) {
        let Some(held) = gate.hold(&self.row.id) else {
            tracing::debug!(vm_id = %self.row.id, "package check already running");
            return;
        };
        tokio::spawn(async move {
            self.run().await;
            drop(held);
        });
    }

    /// Opens an offer for the approved packages the VM is missing, once it is RUNNING.
    async fn run(&self) {
        let vm_id = &self.row.id;
        if !self.settled_running().await {
            tracing::debug!(vm_id = %vm_id, "vm not running: no package check");
            return;
        }
        let names: Vec<String> = match self.packages.approved(&self.row.user_id).await {
            Ok(rows) => rows.into_iter().map(|r| r.package).collect(),
            Err(e) => {
                tracing::warn!(vm_id = %vm_id, error = %e, "approved packages unreadable");
                return;
            }
        };
        if names.is_empty() {
            return;
        }
        if let Some(missing) = self.missing(&names).await.filter(|m| !m.is_empty()) {
            self.open(&missing).await;
        }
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

    /// Opens an offer for `missing` and appends its event; nothing while one is already open.
    async fn open(&self, missing: &[String]) {
        let (user_id, vm_id) = (&self.row.user_id, &self.row.id);
        let offer = match self.packages.open_offer(user_id, vm_id, missing).await {
            Ok(Some(offer)) => offer,
            Ok(None) => return tracing::debug!(vm_id = %vm_id, "a package offer is already open"),
            Err(e) => return tracing::warn!(vm_id = %vm_id, error = %e, "package offer not opened"),
        };
        let payload = json!({ "vm_id": vm_id, "offer_id": offer.id, "packages": offer.packages });
        let appended = self
            .packages
            .append_event(user_id, vm_id, EVENT_OFFER_OPENED, &payload)
            .await;
        if let Err(e) = appended {
            tracing::warn!(vm_id = %vm_id, error = %e, "package offer event not recorded");
        }
    }
}

/// A VM brought up by start, reset or restore gets an offer for the approved packages it is
/// missing; a resume, an empty list, nothing missing or an open offer gets none.
#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::clock::FakeClock;
    use crate::desktop::FakeDesktopDriver;
    use crate::driver::FakeDriver;
    use crate::lifecycle::Lifecycle;
    use crate::machine::VmKind;
    use crate::memory::MemStore;
    use crate::packages::PackagesMem;
    use crate::store::VmKey;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const START: i64 = 1_000_000;
    /// Long enough for a bring-up to settle and its check to finish (virtual time).
    const SETTLED: Duration = Duration::from_secs(5);

    struct Fx {
        lc: Lifecycle,
        desktops: Arc<FakeDesktopDriver>,
        packages: Arc<PackagesMem>,
    }

    fn fixture() -> Fx {
        let store = Arc::new(MemStore::new());
        let desktops = Arc::new(FakeDesktopDriver::new());
        let packages = Arc::new(PackagesMem::new());
        let lc = Lifecycle::new(
            store,
            Arc::new(FakeDriver::new()),
            Arc::new(FakeClock::new(START)),
            "img-1".into(),
        )
        .with_desktops(desktops.clone())
        .with_packages(packages.clone());
        Fx {
            lc,
            desktops,
            packages,
        }
    }

    fn key() -> VmKey {
        VmKey {
            user_id: USER.into(),
            kind: VmKind::Shared,
            agent_id: None,
        }
    }

    impl Fx {
        async fn approve(&self, names: &[&str]) {
            let names: Vec<String> = names.iter().map(|&n| n.to_owned()).collect();
            self.packages.approve(USER, AGENT, &names).await.unwrap();
        }

        /// Starts the VM with nothing approved yet, so the start itself opens no offer.
        async fn start_then_approve(&self, names: &[&str]) -> VmRow {
            let row = self.lc.ensure_running(&key()).await.unwrap();
            tokio::time::sleep(SETTLED).await;
            self.approve(names).await;
            row
        }

        /// The payloads of every offer-opened event so far.
        fn opened(&self) -> Vec<Value> {
            let events = self.packages.events().into_iter();
            events
                .filter(|(_, _, t, _)| t == EVENT_OFFER_OPENED)
                .map(|(_, _, _, payload)| payload)
                .collect()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_start_offers_the_approved_packages_it_is_missing() {
        let f = fixture();
        f.approve(&["htop", "jq"]).await;
        f.desktops.set_installed(&["jq"]);
        let row = f.lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        let offer = f
            .packages
            .offer_for_vm(USER, &row.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(offer.packages, vec!["htop".to_string()]);
        let payload = json!({ "vm_id": row.id, "offer_id": offer.id, "packages": ["htop"] });
        assert_eq!(f.opened(), vec![payload]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_reset_offers_the_missing_packages() {
        let f = fixture();
        f.start_then_approve(&["htop"]).await;
        f.lc.reset(&key()).await.unwrap();
        f.lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        assert_eq!(f.opened().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_restore_offers_the_missing_packages_but_a_resume_does_not() {
        let f = fixture();
        f.start_then_approve(&["htop"]).await;
        f.lc.sleep(&key()).await.unwrap();
        f.lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        assert!(f.desktops.package_checks().is_empty(), "a resume checked");
        f.lc.sleep(&key()).await.unwrap();
        f.lc.sleep(&key()).await.unwrap();
        f.lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        assert_eq!(f.opened().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn no_approvals_or_nothing_missing_opens_no_offer() {
        let f = fixture();
        f.start_then_approve(&["htop"]).await;
        assert!(
            f.desktops.package_checks().is_empty(),
            "checked an empty list"
        );
        f.desktops.set_installed(&["htop"]);
        f.lc.reset(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        assert_eq!(f.desktops.package_checks().len(), 1);
        assert_eq!(f.opened(), Vec::<Value>::new());
    }

    #[tokio::test(start_paused = true)]
    async fn an_open_offer_blocks_a_second_one() {
        let f = fixture();
        let row = f.start_then_approve(&["htop"]).await;
        let mine = vec!["jq".to_string()];
        let open = f.packages.open_offer(USER, &row.id, &mine).await.unwrap();
        f.lc.reset(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        assert_eq!(f.opened(), Vec::<Value>::new());
        assert_eq!(f.packages.offer_for_vm(USER, &row.id).await.unwrap(), open);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_check_neither_delays_the_bring_up_nor_runs_twice() {
        let f = fixture();
        f.approve(&["htop"]).await;
        let slow = Duration::from_secs(3600);
        f.desktops.set_check_delay(slow);
        let began = tokio::time::Instant::now();
        f.lc.ensure_running(&key()).await.unwrap();
        assert!(began.elapsed() < slow, "the bring-up waited for the check");
        tokio::time::sleep(SETTLED).await;
        f.lc.reset(&key()).await.unwrap();
        tokio::time::sleep(slow * 2).await;
        assert_eq!(f.desktops.package_checks().len(), 1);
        assert_eq!(f.opened().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn checks_never_exceed_the_daemon_limit() {
        let f = fixture();
        let names: Vec<String> = (0..=MAX_PACKAGES_PER_CALL)
            .map(|i| format!("p{i}"))
            .collect();
        f.packages.approve(USER, AGENT, &names).await.unwrap();
        f.lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        let sizes: Vec<usize> = f.desktops.package_checks().iter().map(Vec::len).collect();
        assert_eq!(sizes, vec![MAX_PACKAGES_PER_CALL, 1]);
        assert_eq!(f.opened().len(), 1);
    }
}
