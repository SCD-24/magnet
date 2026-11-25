//! Reinstalls of approved local debs: apt names first, then the debs from their recorded file,
//! never a deb through apt; a name that is not a deb row (forgotten, or the store unreadable)
//! goes to apt as before.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;

use crate::desktop::PackageDriver;
use crate::lifecycle::Lifecycle;
use crate::memory::{Write, WriteFault};
use crate::packages::{
    ApprovedPackage, DebEntry, FailedPackage, Offer, OfferResult, OfferStatus, PackageStore,
    EVENT_REINSTALLED,
};
use crate::store::StoreError;

use super::tests::{fixture, key, names, Fx, AGENT, ALL_RETRIES, SETTLED, USER};
use super::{Reinstaller, REASON_DEB_NEEDS_ANSWER, REASON_TAINT};

const APT: &str = "reinstall_packages";
const DEBS: &str = "reinstall_local_debs";

/// The approval of a local `.deb` of `name` in the agent's home.
fn deb(name: &str) -> DebEntry {
    DebEntry {
        package: name.to_owned(),
        version: "1.0-1".into(),
        path: format!("/home/agent-x/dl/{name}.deb"),
        sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".into(),
    }
}

fn failure(package: &str, reason: &str) -> FailedPackage {
    FailedPackage {
        package: package.to_owned(),
        reason: reason.to_owned(),
    }
}

/// Approves a local deb of each name of `list`.
async fn approve_debs(store: &Arc<dyn PackageStore>, list: &[&str]) {
    for &name in list {
        store.approve_deb(USER, AGENT, &deb(name)).await.unwrap();
    }
}

/// `inner` whose `approved` cannot be read.
struct Unreadable(Arc<dyn PackageStore>);

#[async_trait]
impl PackageStore for Unreadable {
    async fn approve(&self, user: &str, agent: &str, names: &[String]) -> Result<(), StoreError> {
        self.0.approve(user, agent, names).await
    }

    async fn approve_deb(&self, user: &str, agent: &str, e: &DebEntry) -> Result<(), StoreError> {
        self.0.approve_deb(user, agent, e).await
    }

    async fn approved(&self, _: &str) -> Result<Vec<ApprovedPackage>, StoreError> {
        Err(StoreError::Backend("injected".into()))
    }

    async fn forget(&self, user: &str, package: &str) -> Result<bool, StoreError> {
        self.0.forget(user, package).await
    }

    async fn open_offer(
        &self,
        user: &str,
        vm_id: &str,
        packages: &[String],
    ) -> Result<Option<Offer>, StoreError> {
        self.0.open_offer(user, vm_id, packages).await
    }

    async fn offer_for_vm(&self, user: &str, vm_id: &str) -> Result<Option<Offer>, StoreError> {
        self.0.offer_for_vm(user, vm_id).await
    }

    async fn start_offer(&self, user: &str, offer: &str) -> Result<Option<Offer>, StoreError> {
        self.0.start_offer(user, offer).await
    }

    async fn finish_offer(
        &self,
        user: &str,
        offer: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError> {
        self.0.finish_offer(user, offer, result).await
    }

    async fn auto_reinstall(&self, user: &str) -> Result<bool, StoreError> {
        self.0.auto_reinstall(user).await
    }

    async fn set_auto_reinstall(&self, user: &str, on: bool) -> Result<(), StoreError> {
        self.0.set_auto_reinstall(user, on).await
    }

    async fn append_event(
        &self,
        user: &str,
        vm_id: &str,
        event_type: &str,
        payload: &Value,
    ) -> Result<(), StoreError> {
        self.0.append_event(user, vm_id, event_type, payload).await
    }
}

/// Runs the reinstall of `list` on a fresh installing offer, answered (`wake`) or automatic.
async fn reinstall(lc: &Arc<Lifecycle>, list: &[&str], wake: bool) -> OfferResult {
    reinstall_on(lc, lc.packages.clone().unwrap(), list, wake).await
}

/// [`reinstall`] reading approvals from `store`.
async fn reinstall_on(
    lc: &Arc<Lifecycle>,
    store: Arc<dyn PackageStore>,
    list: &[&str],
    wake: bool,
) -> OfferResult {
    let row = lc.ensure_running(&key()).await.unwrap();
    let opened = store.open_offer(USER, &row.id, &names(list)).await;
    let offer = opened.unwrap().unwrap();
    let offer = store.start_offer(USER, &offer.id).await.unwrap().unwrap();
    let job = if wake {
        Reinstaller::new(store.clone(), lc.clone(), key(), offer, names(list))
    } else {
        let driver: Arc<dyn PackageDriver> = lc.desktops.clone();
        let (vms, clock) = (lc.store.clone(), lc.clock.clone());
        Reinstaller::running(
            store.clone(),
            driver,
            vms,
            clock,
            row.clone(),
            offer,
            names(list),
        )
    };
    job.spawn(Duration::ZERO).await.unwrap();
    let done = store.offer_for_vm(USER, &row.id).await.unwrap().unwrap();
    assert_eq!(done.status, OfferStatus::Done);
    done.result.unwrap()
}

/// What [`bring_up_and_answer`] leaves: the fake daemon, the stores and the VM's row.
struct Answered {
    desktops: Arc<crate::desktop::FakeDesktopDriver>,
    mem: Arc<crate::memory::MemStore>,
    row: crate::store::VmRow,
    packages: Arc<dyn PackageStore>,
    events: Box<dyn Fn() -> Vec<(String, Value)>>,
}

impl Answered {
    /// The payloads of every event of `event_type`.
    fn payloads(&self, event_type: &str) -> Vec<Value> {
        let events = (self.events)().into_iter();
        events
            .filter(|(t, _)| t == event_type)
            .map(|(_, p)| p)
            .collect()
    }

    /// The VM's latest offer.
    async fn offer(&self) -> Offer {
        let latest = self.packages.offer_for_vm(USER, &self.row.id).await;
        latest.unwrap().unwrap()
    }
}

/// Approves `debs` and `htop`, brings the VM up, and answers the offer the check opened: a deb
/// is never reinstalled without an answer (#925), so the answered reinstall (the VM is woken
/// first) of every missing name is what runs.
async fn bring_up_and_answer(f: Fx, debs: &[&str]) -> Answered {
    approve_debs(&f.packages, debs).await;
    let row = f.bring_up(&["htop"]).await;
    let offer = f.offer(&row).await;
    assert_eq!(offer.status, OfferStatus::Pending, "nothing ran unanswered");
    assert!(
        f.desktops.package_reinstalls().is_empty(),
        "sent unanswered"
    );
    let started = f.packages.start_offer(USER, &offer.id).await.unwrap();
    let Fx {
        lc,
        desktops,
        packages,
        mem,
        events,
        ..
    } = f;
    let lc = Arc::new(lc);
    let job = Reinstaller::new(
        packages.clone(),
        lc.clone(),
        key(),
        started.unwrap(),
        offer.packages,
    );
    job.spawn(Duration::ZERO).await.unwrap();
    Answered {
        desktops,
        mem,
        row,
        packages,
        events,
    }
}

#[tokio::test(start_paused = true)]
async fn apt_names_install_first_then_debs_and_no_deb_goes_through_apt() {
    let f = fixture();
    let a = bring_up_and_answer(f, &["hello"]).await;
    let calls = a.desktops.package_reinstalls();
    let order: Vec<&str> = calls.iter().map(|(op, _)| *op).collect();
    assert_eq!(order, vec![APT, DEBS]);
    assert_eq!(a.desktops.reinstalls(), vec![names(&["htop"])]);
    assert_eq!(a.desktops.deb_reinstalls(), vec![vec![deb("hello")]]);
    let result = a.offer().await.result.unwrap();
    assert_eq!(result.installed, names(&["htop", "hello"]));
    assert_eq!(a.payloads(EVENT_REINSTALLED).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_missing_or_changed_deb_fails_with_its_reason_while_apt_installs() {
    let f = fixture();
    f.desktops.script_deb("gone", "deb_missing");
    f.desktops.script_deb("edited", "deb_changed");
    let a = bring_up_and_answer(f, &["gone", "edited"]).await;
    let result = a.offer().await.result.unwrap();
    assert_eq!(result.installed, names(&["htop"]));
    let failed = vec![
        failure("gone", "deb_missing"),
        failure("edited", "deb_changed"),
    ];
    assert_eq!(result.failed, failed);
}

#[tokio::test(start_paused = true)]
async fn a_forgotten_row_goes_to_apt_and_is_not_replayed_as_a_deb() {
    let f = fixture();
    approve_debs(&f.packages, &["hello"]).await;
    f.packages.forget(USER, "hello").await.unwrap();
    let Fx { lc, desktops, .. } = f;
    let result = reinstall(&Arc::new(lc), &["hello"], false).await;
    assert_eq!(desktops.reinstalls(), vec![names(&["hello"])]);
    assert!(desktops.deb_reinstalls().is_empty(), "replayed as a deb");
    assert_eq!(result.installed, names(&["hello"]));
    assert_eq!(result.failed, Vec::<FailedPackage>::new());
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_store_sends_every_name_to_apt_and_fails_none_for_it() {
    let f = fixture();
    approve_debs(&f.packages, &["hello"]).await;
    let Fx {
        lc,
        desktops,
        packages,
        ..
    } = f;
    let store: Arc<dyn PackageStore> = Arc::new(Unreadable(packages));
    let result = reinstall_on(&Arc::new(lc), store, &["hello", "htop"], false).await;
    assert_eq!(desktops.reinstalls(), vec![names(&["hello", "htop"])]);
    assert!(desktops.deb_reinstalls().is_empty(), "a deb call");
    assert_eq!(result.installed, names(&["hello", "htop"]));
    assert_eq!(result.failed, Vec::<FailedPackage>::new());
}

/// Apt names and present debs reinstall the same either way; the one difference is the deb,
/// which an answered reinstall installs and an automatic one refuses (#925, was: they agreed).
#[tokio::test(start_paused = true)]
async fn an_automatic_reinstall_installs_the_apt_names_and_refuses_the_debs() {
    let f = fixture();
    let lc = Arc::new(f.lc);
    lc.ensure_running(&key()).await.unwrap();
    tokio::time::sleep(SETTLED).await;
    approve_debs(&f.packages, &["hello", "gone"]).await;
    f.packages
        .approve(USER, AGENT, &names(&["htop"]))
        .await
        .unwrap();
    f.desktops.script_deb("gone", "deb_missing");
    let list = ["hello", "gone", "htop", "jq"];
    let auto = reinstall(&lc, &list, false).await;
    assert_eq!(auto.installed, names(&["htop", "jq"]));
    let refused = vec![
        failure("hello", REASON_DEB_NEEDS_ANSWER),
        failure("gone", REASON_DEB_NEEDS_ANSWER),
    ];
    assert_eq!(auto.failed, refused);
    assert!(f.desktops.deb_reinstalls().is_empty(), "a deb was sent");
    assert!(!tainted(&f.mem), "nothing ran as root");

    let answered = reinstall(&lc, &list, true).await;
    assert_eq!(answered.installed, names(&["htop", "jq", "hello"]));
    assert_eq!(answered.failed, vec![failure("gone", "deb_missing")]);
}

fn tainted(mem: &crate::memory::MemStore) -> bool {
    mem.rows().iter().any(|r| r.root_tainted)
}

/// #925: an answered deb reinstall is a root action: the VM is tainted once the debs are sent.
#[tokio::test(start_paused = true)]
async fn an_answered_deb_reinstall_leaves_the_vm_root_tainted() {
    let f = fixture();
    let a = bring_up_and_answer(f, &["hello"]).await;
    assert_eq!(a.desktops.deb_reinstalls(), vec![vec![deb("hello")]]);
    assert!(
        tainted(&a.mem),
        "the VM is not tainted after a deb reinstall"
    );
}

/// #925: a Reset that cold-boots on a fresh disk while a busy deb call waits for its retry clears
/// the taint; the retry must write it again BEFORE the debs are sent (a write only after the send
/// would let the retried debs run untainted). Shown twice: the write before the retry is made,
/// and when it fails the retry sends nothing.
#[tokio::test(start_paused = true)]
async fn a_reset_during_a_busy_wait_makes_the_retry_write_the_taint_before_it_sends() {
    for write_fails in [false, true] {
        let f = fixture();
        f.desktops.busy_reinstalls(1);
        approve_debs(&f.packages, &["hello"]).await;
        let row = f.bring_up(&[]).await;
        let offer = f.offer(&row).await;
        let started = f
            .packages
            .start_offer(USER, &offer.id)
            .await
            .unwrap()
            .unwrap();
        let lc = Arc::new(f.lc);
        let job = Reinstaller::new(
            f.packages.clone(),
            lc.clone(),
            key(),
            started,
            offer.packages,
        );
        let job = job.spawn(Duration::from_secs(30));
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(tainted(&f.mem), "tainted before the first attempt");
        assert_eq!(
            f.desktops.deb_reinstalls().len(),
            0,
            "the first attempt was busy"
        );
        lc.reset(&key()).await.unwrap();
        lc.ensure_running(&key()).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        assert!(!tainted(&f.mem), "the fresh boot cleared the taint");
        if write_fails {
            // The write before the retry is lost, and so is the one after the (skipped) send.
            f.mem.fail_writes(Write::Taint, WriteFault::Lost, 1);
        }
        job.await.unwrap();
        let done = f
            .packages
            .offer_for_vm(USER, &row.id)
            .await
            .unwrap()
            .unwrap();
        let result = done.result.unwrap();
        if write_fails {
            assert!(
                f.desktops.deb_reinstalls().is_empty(),
                "the retry sent a deb"
            );
            assert_eq!(result.failed, vec![failure("hello", REASON_TAINT)]);
            assert!(!tainted(&f.mem));
        } else {
            assert_eq!(f.desktops.deb_reinstalls(), vec![vec![deb("hello")]]);
            assert_eq!(result.failed, Vec::<FailedPackage>::new());
            assert!(tainted(&f.mem), "the retried debs ran on an untainted VM");
        }
    }
}

/// #925: an apt-only reinstall (automatic, as before) taints nothing.
#[tokio::test(start_paused = true)]
async fn an_apt_only_reinstall_does_not_taint_the_vm() {
    let f = fixture();
    let row = f.bring_up(&["htop"]).await;
    assert_eq!(f.desktops.reinstalls(), vec![names(&["htop"])]);
    assert_eq!(f.offer(&row).await.status, OfferStatus::Done);
    assert!(!f.mem.rows().is_empty() && !tainted(&f.mem));
}

/// #925: when the taint cannot be written no deb is sent, as for `exec_root`; apt still ran.
#[tokio::test(start_paused = true)]
async fn a_taint_that_cannot_be_written_skips_the_debs_and_fails_them_with_its_reason() {
    let f = fixture();
    f.mem.fail_writes(Write::Taint, WriteFault::Lost, 1);
    let a = bring_up_and_answer(f, &["hello", "jq"]).await;
    assert!(a.desktops.deb_reinstalls().is_empty(), "a deb was sent");
    assert_eq!(a.desktops.reinstalls(), vec![names(&["htop"])]);
    assert!(!tainted(&a.mem));
    let result = a.offer().await.result.unwrap();
    assert_eq!(result.installed, names(&["htop"]));
    let failed = vec![failure("hello", REASON_TAINT), failure("jq", REASON_TAINT)];
    assert_eq!(result.failed, failed);
}

#[tokio::test(start_paused = true)]
async fn debs_go_ten_at_a_time_and_busy_calls_are_retried() {
    let f = fixture();
    let list: Vec<String> = (0..11).map(|i| format!("deb{i}")).collect();
    let refs: Vec<&str> = list.iter().map(String::as_str).collect();
    f.desktops.busy_reinstalls(1);
    let a = bring_up_and_answer(f, &refs).await;
    tokio::time::sleep(ALL_RETRIES).await;
    let sizes: Vec<usize> = a.desktops.deb_reinstalls().iter().map(Vec::len).collect();
    assert_eq!(sizes, vec![10, 1]);
    let installed = a.offer().await.result.unwrap().installed;
    assert_eq!(installed, [vec!["htop".to_string()], list].concat());
}
