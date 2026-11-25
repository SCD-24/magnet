//! The automatic reinstall after a bring-up: with the user's switch on, the approved packages
//! the VM is missing are installed without an answer while the VM is kept awake; with it off,
//! or unreadable, the offer waits for the user as before.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::clock::FakeClock;
use crate::config::{IdleTimers, DEFAULT_PAUSE_AFTER_SECS};
use crate::desktop::FakeDesktopDriver;
use crate::driver::FakeDriver;
use crate::lifecycle::Lifecycle;
use crate::machine::{VmKind, VmState};
use crate::memory::MemStore;
use crate::packages::{
    ApprovedPackage, Offer, OfferResult, OfferStatus, PackageStore, PackagesMem,
    EVENT_OFFER_OPENED, EVENT_REINSTALLED, EVENT_REINSTALL_FAILED,
};
use crate::store::{StoreError, VmKey, VmRow};

use super::activity_interval;

pub(super) const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
pub(super) const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const START: i64 = 1_000_000;
/// Long enough for a bring-up, its check and a quick reinstall to settle (virtual time).
pub(super) const SETTLED: Duration = Duration::from_secs(5);
/// A configured pause timeout far shorter than the default, in seconds.
const SHORT_PAUSE: i64 = 30;
/// Longer than every busy retry of one reinstall call (virtual time).
pub(super) const ALL_RETRIES: Duration = Duration::from_secs(600);

/// [`PackagesMem`] whose `auto_reinstall` switch cannot be read (`switch_fails`) or whose
/// `start_offer` fails (`start_fails`).
#[derive(Default)]
struct Faults {
    mem: PackagesMem,
    switch_fails: bool,
    start_fails: bool,
}

#[async_trait]
impl PackageStore for Faults {
    async fn approve(&self, user: &str, agent: &str, names: &[String]) -> Result<(), StoreError> {
        self.mem.approve(user, agent, names).await
    }

    async fn approve_deb(
        &self,
        user: &str,
        agent: &str,
        entry: &crate::packages::DebEntry,
    ) -> Result<(), StoreError> {
        self.mem.approve_deb(user, agent, entry).await
    }

    async fn approved(&self, user_id: &str) -> Result<Vec<ApprovedPackage>, StoreError> {
        self.mem.approved(user_id).await
    }

    async fn forget(&self, user_id: &str, package: &str) -> Result<bool, StoreError> {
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

    async fn start_offer(&self, user: &str, offer_id: &str) -> Result<Option<Offer>, StoreError> {
        if self.start_fails {
            return Err(StoreError::Backend("injected".into()));
        }
        self.mem.start_offer(user, offer_id).await
    }

    async fn finish_offer(
        &self,
        user_id: &str,
        offer_id: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError> {
        self.mem.finish_offer(user_id, offer_id, result).await
    }

    async fn auto_reinstall(&self, user_id: &str) -> Result<bool, StoreError> {
        if self.switch_fails {
            return Err(StoreError::Backend("injected".into()));
        }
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

pub(super) struct Fx {
    pub(super) lc: Lifecycle,
    pub(super) desktops: Arc<FakeDesktopDriver>,
    pub(super) packages: Arc<dyn PackageStore>,
    /// The VM store `lc` runs on, to read the root taint and to inject write faults.
    pub(super) mem: Arc<MemStore>,
    clock: Arc<FakeClock>,
    /// Every event appended so far, as `(type, payload)`.
    pub(super) events: Box<dyn Fn() -> Vec<(String, Value)>>,
}

/// The in-memory lifecycle over `packages`.
fn fixture_over(
    packages: Arc<dyn PackageStore>,
    events: Box<dyn Fn() -> Vec<(String, Value)>>,
) -> Fx {
    let desktops = Arc::new(FakeDesktopDriver::new());
    let clock = Arc::new(FakeClock::new(START));
    let mem = Arc::new(MemStore::new());
    let lc = Lifecycle::new(
        mem.clone(),
        Arc::new(FakeDriver::new()),
        clock.clone(),
        "img-1".into(),
    )
    .with_desktops(desktops.clone())
    .with_packages(packages.clone());
    Fx {
        lc,
        desktops,
        packages,
        mem,
        clock,
        events,
    }
}

/// Every `(type, payload)` `mem` recorded.
fn events_of(mem: &PackagesMem) -> Vec<(String, Value)> {
    let events = mem.events().into_iter();
    events.map(|(_, _, t, payload)| (t, payload)).collect()
}

pub(super) fn fixture() -> Fx {
    let mem = Arc::new(PackagesMem::new());
    let seen = mem.clone();
    fixture_over(mem, Box::new(move || events_of(&seen)))
}

pub(super) fn key() -> VmKey {
    VmKey {
        user_id: USER.into(),
        kind: VmKind::Shared,
        agent_id: None,
    }
}

pub(super) fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|&n| n.to_owned()).collect()
}

impl Fx {
    /// Approves `approved` and brings the VM up; its row once the check settled.
    pub(super) async fn bring_up(&self, approved: &[&str]) -> VmRow {
        let approved = names(approved);
        self.packages.approve(USER, AGENT, &approved).await.unwrap();
        let row = self.lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        row
    }

    /// The VM's latest offer.
    pub(super) async fn offer(&self, row: &VmRow) -> Offer {
        let latest = self.packages.offer_for_vm(USER, &row.id).await;
        latest.unwrap().unwrap()
    }

    /// The payloads of every event of `event_type`.
    pub(super) fn payloads(&self, event_type: &str) -> Vec<Value> {
        let events = (self.events)().into_iter();
        events
            .filter(|(t, _)| t == event_type)
            .map(|(_, p)| p)
            .collect()
    }
}

#[tokio::test(start_paused = true)]
async fn auto_on_installs_the_missing_approved_packages_without_an_answer() {
    let f = fixture();
    f.desktops.set_installed(&["jq"]);
    let row = f.bring_up(&["htop", "jq"]).await;
    assert_eq!(f.desktops.reinstalls(), vec![names(&["htop"])]);
    let offer = f.offer(&row).await;
    assert_eq!(offer.status, OfferStatus::Done);
    let result = offer.result.unwrap();
    assert_eq!(
        (result.installed, result.failed),
        (names(&["htop"]), vec![])
    );
    let opened = json!({
        "vm_id": row.id, "offer_id": offer.id, "packages": ["htop"], "auto": true,
    });
    assert_eq!(f.payloads(EVENT_OFFER_OPENED), vec![opened]);
    let done = json!({
        "vm_id": row.id, "offer_id": offer.id, "installed": ["htop"], "failed": [], "auto": true,
    });
    assert_eq!(f.payloads(EVENT_REINSTALLED), vec![done]);
}

#[tokio::test(start_paused = true)]
async fn a_long_automatic_reinstall_keeps_its_vm_from_pausing() {
    let f = fixture();
    f.desktops.busy_reinstalls(3);
    let row = f.bring_up(&["htop"]).await;
    f.clock.advance(DEFAULT_PAUSE_AFTER_SECS + 1);
    tokio::time::sleep(activity_interval(DEFAULT_PAUSE_AFTER_SECS) + SETTLED).await;
    f.lc.idle_tick(&IdleTimers::default()).await;
    let vm = f.lc.store.get(&key()).await.unwrap().unwrap();
    assert_eq!(vm.state, VmState::Running, "busy waits run 210 s");
    tokio::time::sleep(ALL_RETRIES).await;
    assert_eq!(f.offer(&row).await.status, OfferStatus::Done);
}

#[tokio::test(start_paused = true)]
async fn a_short_pause_timeout_paces_the_automatic_reinstall_activity() {
    let mut f = fixture();
    f.lc = f.lc.with_pause_after(SHORT_PAUSE);
    f.desktops.busy_reinstalls(3);
    let row = f.bring_up(&["htop"]).await;
    f.clock.advance(SHORT_PAUSE + 1);
    tokio::time::sleep(activity_interval(SHORT_PAUSE) + SETTLED).await;
    let timers = IdleTimers {
        pause_after: SHORT_PAUSE,
        ..IdleTimers::default()
    };
    f.lc.idle_tick(&timers).await;
    let vm = f.lc.store.get(&key()).await.unwrap().unwrap();
    assert_eq!(vm.state, VmState::Running, "paused mid-install");
    tokio::time::sleep(ALL_RETRIES).await;
    assert_eq!(f.offer(&row).await.status, OfferStatus::Done);
}

#[tokio::test(start_paused = true)]
async fn auto_off_leaves_a_pending_offer_and_installs_nothing() {
    let f = fixture();
    f.packages.set_auto_reinstall(USER, false).await.unwrap();
    let row = f.bring_up(&["htop"]).await;
    let offer = f.offer(&row).await;
    assert_eq!(offer.status, OfferStatus::Pending);
    assert_eq!(f.desktops.reinstalls(), Vec::<Vec<String>>::new());
    let opened = json!({ "vm_id": row.id, "offer_id": offer.id, "packages": ["htop"] });
    assert_eq!(f.payloads(EVENT_OFFER_OPENED), vec![opened]);
}

#[tokio::test(start_paused = true)]
async fn nothing_missing_installs_nothing() {
    let f = fixture();
    f.desktops.set_installed(&["htop"]);
    let row = f.bring_up(&["htop"]).await;
    assert_eq!(f.desktops.reinstalls(), Vec::<Vec<String>>::new());
    let none = f.packages.offer_for_vm(USER, &row.id).await.unwrap();
    assert_eq!(none, None);
}

#[tokio::test(start_paused = true)]
async fn a_failed_automatic_reinstall_is_recorded_and_keeps_the_approvals() {
    let f = fixture();
    f.desktops.fail_reinstall("htop", "unable_to_locate");
    let row = f.bring_up(&["htop"]).await;
    let offer = f.offer(&row).await;
    assert_eq!(offer.status, OfferStatus::Done);
    let failed = json!({
        "vm_id": row.id, "offer_id": offer.id, "installed": [], "failed": ["htop"], "auto": true,
    });
    assert_eq!(f.payloads(EVENT_REINSTALL_FAILED), vec![failed]);
    let approved = f.packages.approved(USER).await.unwrap();
    let approved: Vec<String> = approved.into_iter().map(|r| r.package).collect();
    assert_eq!(approved, names(&["htop"]));
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_switch_falls_back_to_a_pending_offer() {
    let mem = Arc::new(Faults {
        switch_fails: true,
        ..Faults::default()
    });
    let seen = mem.clone();
    let f = fixture_over(mem, Box::new(move || events_of(&seen.mem)));
    let row = f.bring_up(&["htop"]).await;
    assert_eq!(f.offer(&row).await.status, OfferStatus::Pending);
    assert_eq!(f.desktops.reinstalls(), Vec::<Vec<String>>::new());
}

#[tokio::test(start_paused = true)]
async fn an_offer_that_fails_to_start_is_pending_and_not_recorded_as_automatic() {
    let mem = Arc::new(Faults {
        start_fails: true,
        ..Faults::default()
    });
    mem.mem.set_auto_reinstall(USER, true).await.unwrap();
    let seen = mem.clone();
    let f = fixture_over(mem, Box::new(move || events_of(&seen.mem)));
    let row = f.bring_up(&["htop"]).await;
    let offer = f.offer(&row).await;
    assert_eq!(offer.status, OfferStatus::Pending);
    assert_eq!(f.desktops.reinstalls(), Vec::<Vec<String>>::new());
    let opened = json!({ "vm_id": row.id, "offer_id": offer.id, "packages": ["htop"] });
    assert_eq!(f.payloads(EVENT_OFFER_OPENED), vec![opened]);
}

#[test]
fn reinstall_activity_is_paced_to_the_configured_pause_timeout() {
    assert_eq!(
        activity_interval(DEFAULT_PAUSE_AFTER_SECS),
        Duration::from_secs(60)
    );
    assert_eq!(activity_interval(30), Duration::from_secs(3));
    assert_eq!(activity_interval(5), Duration::from_secs(1), "the floor");
}
