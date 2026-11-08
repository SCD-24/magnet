//! The package RPCs over the in-memory lifecycle: listing, answering (validation, reinstall with
//! busy retry and partial failure, dismissal) and forgetting.

use serde_json::{json, Value};
use tonic::Code;

use super::reinstall::{activity_interval, REASON_BUSY, REASON_DRIVER, REASON_NOT_READY};
use super::*;
use crate::clock::FakeClock;
use crate::config::{IdleTimers, DEFAULT_PAUSE_AFTER_SECS};
use crate::desktop::{FakeDesktopDriver, REINSTALL_PACKAGES_PER_CALL};
use crate::driver::FakeDriver;
use crate::lifecycle::Lifecycle;
use crate::machine::VmState;
use crate::memory::MemStore;
use crate::packages::{BUSY_ATTEMPTS, EVENT_REINSTALLED, EVENT_REINSTALL_FAILED};
use crate::settings::Change;
use crate::store::VmKey;

#[path = "packages_faults.rs"]
mod faults;

use faults::Faulty;

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
const START: i64 = 1_000_000;
/// Long enough for a bring-up and its package check to settle (virtual time).
const SETTLED: Duration = Duration::from_secs(5);
/// A base delay short enough not to matter to tests that do not time the retries.
const FAST: Duration = Duration::from_millis(1);
/// How long a driver call takes in the tests that time a wake (virtual time).
const WAKE: Duration = Duration::from_secs(15);

struct Fx {
    svc: ComputerService,
    lc: Arc<Lifecycle>,
    desktops: Arc<FakeDesktopDriver>,
    packages: Arc<Faulty>,
    driver: Arc<FakeDriver>,
    clock: Arc<FakeClock>,
}

fn fixture() -> Fx {
    let desktops = Arc::new(FakeDesktopDriver::new());
    let packages = Arc::new(Faulty::default());
    let (driver, clock) = (Arc::new(FakeDriver::new()), Arc::new(FakeClock::new(START)));
    let lc = Lifecycle::new(
        Arc::new(MemStore::new()),
        driver.clone(),
        clock.clone(),
        "img-1".into(),
    )
    .with_desktops(desktops.clone())
    .with_packages(packages.clone());
    let lc = Arc::new(lc);
    Fx {
        svc: ComputerService::new(lc.clone()),
        lc,
        desktops,
        packages,
        driver,
        clock,
    }
}

fn shared() -> VmKey {
    VmKey {
        user_id: USER.into(),
        kind: VmKind::Shared,
        agent_id: None,
    }
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|&n| n.to_owned()).collect()
}

fn answer(offer_id: &str, reinstall: &[&str], forget: &[&str]) -> AnswerOfferRequest {
    AnswerOfferRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        offer_id: offer_id.into(),
        reinstall: names(reinstall),
        forget: names(forget),
    }
}

impl Fx {
    /// Starts the user's shared VM, approves `approved` and opens an offer for `offered`.
    async fn offer(&self, approved: &[&str], offered: &[&str]) -> Offer {
        let row = self.lc.ensure_running(&shared()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        self.packages
            .approve(USER, AGENT, &names(approved))
            .await
            .unwrap();
        let offered = names(offered);
        let open = self.packages.open_offer(USER, &row.id, &offered);
        open.await.unwrap().unwrap()
    }

    /// Answers and waits for the reinstall task, if any; the answered status.
    async fn answer(&self, r: &AnswerOfferRequest, base: Duration) -> OfferStatus {
        let (status, job) = self.svc.answer(r, base).await.unwrap();
        if let Some(job) = job {
            job.await.unwrap();
        }
        status
    }

    /// The user's shared VM as stored now.
    async fn vm(&self) -> VmRow {
        self.lc.store.get(&shared()).await.unwrap().unwrap()
    }

    /// One idle scan with the default timers, once the clock passed the pause timeout.
    async fn idle_past_pause(&self) {
        self.clock.advance(DEFAULT_PAUSE_AFTER_SECS + 1);
        self.lc.idle_tick(&IdleTimers::default()).await;
    }

    async fn stored(&self, offer: &Offer) -> Offer {
        let latest = self.packages.offer_for_vm(USER, &offer.vm_id).await;
        latest.unwrap().unwrap()
    }

    /// The `(type, payload)` of every reinstall outcome event.
    fn outcomes(&self) -> Vec<(String, Value)> {
        let events = self.packages.mem.events().into_iter();
        events
            .filter(|(_, _, t, _)| t == EVENT_REINSTALLED || t == EVENT_REINSTALL_FAILED)
            .map(|(_, _, t, payload)| (t, payload))
            .collect()
    }
}

#[tokio::test(start_paused = true)]
async fn lists_the_approved_packages_and_the_shared_vms_latest_offer() {
    let f = fixture();
    let offer = f.offer(&["htop", "jq"], &["htop"]).await;
    let list = f.svc.package_list(USER, AGENT).await.unwrap();
    let approved: Vec<_> = list.approved.iter().map(|a| a.name.as_str()).collect();
    assert_eq!(approved, ["htop", "jq"]);
    assert!(list.approved[0].approved_at.ends_with('Z'));
    let listed = list.offer.unwrap();
    assert_eq!((listed.id, listed.packages), (offer.id, names(&["htop"])));
    assert_eq!(listed.status, "pending");
    assert_eq!(listed.created_at, rfc3339(offer.created_at));
    assert!(list.shared && list.auto_reinstall);
}

#[tokio::test]
async fn auto_reinstall_is_set_per_user_and_listed_as_stored() {
    let f = fixture();
    let svc = &f.svc;
    let on = |user| async move { svc.package_list(user, AGENT).await.unwrap().auto_reinstall };
    assert!(!svc.set_auto_reinstall(USER, false).await.unwrap() && !on(USER).await);
    assert!(on(OTHER_USER).await, "other users keep the default");
    assert!(svc.set_auto_reinstall(USER, true).await.unwrap() && on(USER).await);
}

#[tokio::test(start_paused = true)]
async fn an_isolated_agent_without_a_vm_lists_no_offer_and_is_not_shared() {
    let f = fixture();
    f.offer(&["htop"], &["htop"]).await;
    let isolated = Change {
        isolated: true,
        shared_enabled: false,
        expected_version: 0,
        ..Change::default()
    };
    f.lc.update_settings(USER, AGENT, &isolated).await.unwrap();
    let list = f.svc.package_list(USER, AGENT).await.unwrap();
    assert_eq!(list.approved.len(), 1);
    assert_eq!(list.offer, None);
    assert!(!list.shared);
}

#[tokio::test(start_paused = true)]
async fn an_answer_names_a_pending_offer_and_disjoint_subsets_of_it() {
    let f = fixture();
    let offer = f.offer(&["htop", "jq"], &["htop", "jq"]).await;
    let svc = &f.svc;
    let code = |r: AnswerOfferRequest| async move { svc.answer(&r, FAST).await.unwrap_err() };
    assert_eq!(code(answer("nope", &[], &[])).await.code(), Code::NotFound);
    let mut other = answer(&offer.id, &[], &[]);
    other.user_id = OTHER_USER.into();
    assert_eq!(code(other).await.code(), Code::NotFound);
    let outside = answer(&offer.id, &["vim"], &[]);
    assert_eq!(code(outside).await.code(), Code::InvalidArgument);
    let overlap = answer(&offer.id, &["htop"], &["htop", "jq"]);
    assert_eq!(code(overlap).await.code(), Code::InvalidArgument);
    assert_eq!(f.stored(&offer).await.status, OfferStatus::Pending);
    f.answer(&answer(&offer.id, &[], &[]), FAST).await;
    let again = code(answer(&offer.id, &[], &[])).await;
    assert_eq!(
        (again.code(), again.message()),
        (Code::FailedPrecondition, OFFER_NOT_PENDING)
    );
}

#[tokio::test(start_paused = true)]
async fn a_reinstall_retries_while_busy_and_records_a_partial_failure() {
    let f = fixture();
    let offer = f
        .offer(&["htop", "jq", "vim"], &["htop", "jq", "vim"])
        .await;
    f.desktops.fail_reinstall("jq", "not_found");
    f.desktops.busy_reinstalls(2);
    let began = tokio::time::Instant::now();
    let r = answer(&offer.id, &["htop", "jq"], &["vim"]);
    assert_eq!(f.answer(&r, BUSY_BASE_DELAY).await, OfferStatus::Installing);
    assert_eq!(began.elapsed(), BUSY_BASE_DELAY * 3, "waits 30 s then 60 s");
    assert_eq!(f.desktops.reinstalls(), vec![names(&["htop", "jq"])]);
    let result = f.stored(&offer).await.result.unwrap();
    assert_eq!(result.installed, names(&["htop"]));
    let failed = FailedPackage {
        package: "jq".into(),
        reason: "not_found".into(),
    };
    assert_eq!(result.failed, vec![failed]);
    let approved = f.packages.approved(USER).await.unwrap();
    assert_eq!(approved.len(), 2, "vim was forgotten");
    let payload = json!({ "vm_id": offer.vm_id, "offer_id": offer.id,
        "installed": ["htop"], "failed": ["jq"] });
    assert_eq!(f.outcomes(), vec![(EVENT_REINSTALL_FAILED.into(), payload)]);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_stays_busy_or_fails_fails_every_name() {
    let f = fixture();
    let offer = f.offer(&["htop"], &["htop"]).await;
    f.desktops
        .busy_reinstalls(usize::try_from(BUSY_ATTEMPTS).unwrap());
    f.answer(&answer(&offer.id, &["htop"], &[]), FAST).await;
    let failed = f.stored(&offer).await.result.unwrap().failed;
    assert_eq!(failed[0].reason, REASON_BUSY);
    assert_eq!(f.desktops.reinstalls().len(), 0);
    let offer = f.offer(&["jq"], &["jq"]).await;
    f.desktops.fail_on("reinstall_packages");
    f.answer(&answer(&offer.id, &["jq"], &[]), FAST).await;
    let failed = f.stored(&offer).await.result.unwrap().failed;
    assert_eq!(failed[0].reason, REASON_DRIVER);
}

#[tokio::test(start_paused = true)]
async fn a_reinstall_installs_only_approved_names_in_daemon_sized_chunks() {
    let f = fixture();
    let many: Vec<String> = (0..=REINSTALL_PACKAGES_PER_CALL)
        .map(|i| format!("p{i}"))
        .collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    let mut offered = many.clone();
    offered.push("gone");
    let offer = f.offer(&many, &offered).await;
    let r = answer(&offer.id, &offered, &[]);
    assert_eq!(f.answer(&r, FAST).await, OfferStatus::Installing);
    let sizes: Vec<usize> = f.desktops.reinstalls().iter().map(Vec::len).collect();
    assert_eq!(sizes, vec![REINSTALL_PACKAGES_PER_CALL, 1]);
    let stored = f.stored(&offer).await;
    assert_eq!(stored.status, OfferStatus::Done);
    assert_eq!(stored.result.unwrap().installed, names(&many));
    let events = f.outcomes();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, EVENT_REINSTALLED);
}

#[tokio::test(start_paused = true)]
async fn answering_a_paused_vm_returns_at_once_and_the_reinstall_wakes_it() {
    let f = fixture();
    let offer = f.offer(&["htop"], &["htop"]).await;
    f.idle_past_pause().await;
    f.driver.set_delay(WAKE);
    let began = tokio::time::Instant::now();
    let r = answer(&offer.id, &["htop"], &[]);
    let (status, job) = f.svc.answer(&r, FAST).await.unwrap();
    assert_eq!(
        (status, began.elapsed()),
        (OfferStatus::Installing, Duration::ZERO)
    );
    assert_eq!(f.vm().await.state, VmState::Paused);
    assert_eq!(f.stored(&offer).await.status, OfferStatus::Installing);
    job.unwrap().await.unwrap();
    assert_eq!(f.vm().await.state, VmState::Running);
    assert_eq!(f.driver.count("resume"), 1);
    let result = f.stored(&offer).await.result.unwrap();
    assert_eq!(result.installed, names(&["htop"]));
}

#[tokio::test(start_paused = true)]
async fn a_vm_that_does_not_wake_fails_every_name_as_not_ready() {
    let f = fixture();
    let offer = f.offer(&["htop", "jq"], &["htop", "jq"]).await;
    f.idle_past_pause().await;
    f.driver.fail_on("resume");
    let r = answer(&offer.id, &["htop", "jq"], &[]);
    assert_eq!(f.answer(&r, FAST).await, OfferStatus::Installing);
    let stored = f.stored(&offer).await;
    assert_eq!(stored.status, OfferStatus::Done);
    let not_ready = failed(&names(&["htop", "jq"]), REASON_NOT_READY);
    assert_eq!(stored.result, Some(not_ready));
    assert_eq!(f.desktops.reinstalls().len(), 0);
    let payload = json!({ "vm_id": offer.vm_id, "offer_id": offer.id,
        "installed": [], "failed": ["htop", "jq"] });
    assert_eq!(f.outcomes(), vec![(EVENT_REINSTALL_FAILED.into(), payload)]);
}

#[tokio::test(start_paused = true)]
async fn a_failed_forget_finishes_the_offer_and_a_failed_finish_is_retried() {
    let f = fixture();
    let offer = f.offer(&["htop", "jq"], &["htop", "jq"]).await;
    f.packages.fail_forgets(1);
    let err = f
        .svc
        .answer(&answer(&offer.id, &["htop"], &["jq"]), FAST)
        .await;
    assert_eq!(err.unwrap_err().code(), Code::Internal);
    let result = f.stored(&offer).await.result;
    assert_eq!(result, Some(failed(&names(&["htop"]), REASON_ANSWER)));
    assert_eq!(f.desktops.reinstalls().len(), 0);
    let offer = f.offer(&["htop"], &["htop"]).await;
    f.packages.fail_finishes(1);
    f.answer(&answer(&offer.id, &["htop"], &[]), FAST).await;
    let stored = f.stored(&offer).await;
    assert_eq!(stored.status, OfferStatus::Done, "the retry landed");
    assert_eq!(stored.result.unwrap().installed, names(&["htop"]));
}

#[tokio::test(start_paused = true)]
async fn a_long_reinstall_keeps_its_vm_from_pausing() {
    let f = fixture();
    let offer = f.offer(&["htop"], &["htop"]).await;
    f.desktops.busy_reinstalls(3);
    let r = answer(&offer.id, &["htop"], &[]);
    let (_, job) = f.svc.answer(&r, BUSY_BASE_DELAY).await.unwrap();
    f.clock.advance(DEFAULT_PAUSE_AFTER_SECS + 1);
    tokio::time::sleep(activity_interval(DEFAULT_PAUSE_AFTER_SECS) + SETTLED).await;
    f.lc.idle_tick(&IdleTimers::default()).await;
    assert_eq!(f.vm().await.state, VmState::Running, "busy waits run 210 s");
    job.unwrap().await.unwrap();
    assert_eq!(f.stored(&offer).await.status, OfferStatus::Done);
}

#[tokio::test(start_paused = true)]
async fn a_losing_concurrent_answer_forgets_nothing() {
    let f = fixture();
    let offer = f
        .offer(&["htop", "jq", "vim"], &["htop", "jq", "vim"])
        .await;
    let (a, b) = (
        answer(&offer.id, &["htop"], &["jq"]),
        answer(&offer.id, &["htop"], &["vim"]),
    );
    f.packages.yield_on_approved();
    let (a, b) = tokio::join!(f.svc.answer(&a, FAST), f.svc.answer(&b, FAST));
    let (won, lost) = if a.is_ok() { (a, b) } else { (b, a) };
    assert_eq!(lost.unwrap_err().message(), OFFER_NOT_PENDING);
    won.unwrap().1.unwrap().await.unwrap();
    let approved = f.packages.approved(USER).await.unwrap();
    assert_eq!(approved.len(), 2, "only the winner's forget applied");
}

#[tokio::test(start_paused = true)]
async fn an_empty_reinstall_dismisses_the_offer() {
    let f = fixture();
    let offer = f.offer(&["htop"], &["htop", "gone"]).await;
    let r = answer(&offer.id, &["gone"], &["htop"]);
    assert_eq!(f.answer(&r, FAST).await, OfferStatus::Done);
    let stored = f.stored(&offer).await;
    assert_eq!(stored.status, OfferStatus::Done);
    assert_eq!(stored.result, Some(OfferResult::default()));
    assert_eq!(f.desktops.reinstalls().len(), 0);
    assert_eq!(f.outcomes().len(), 0);
    assert_eq!(f.packages.approved(USER).await.unwrap().len(), 0);
}

#[tokio::test]
async fn forget_removes_an_approved_name_and_refuses_bad_or_absent_ones() {
    let f = fixture();
    f.packages
        .approve(USER, AGENT, &names(&["g++"]))
        .await
        .unwrap();
    f.svc.forget(USER, "g++").await.unwrap();
    assert_eq!(f.packages.approved(USER).await.unwrap().len(), 0);
    let absent = f.svc.forget(USER, "g++").await.unwrap_err();
    assert_eq!(absent.code(), Code::NotFound);
    let long = "a".repeat(NAME_MAX + 1);
    for bad in ["a", "Htop", "-x", "a b", long.as_str()] {
        let err = f.svc.forget(USER, bad).await.unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument, "{bad}");
    }
}
