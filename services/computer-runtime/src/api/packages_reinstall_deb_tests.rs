//! Reinstalls of approved local debs: apt names first, then the debs from their recorded file,
//! never a deb through apt; a name that is not a deb row (forgotten, or the store unreadable)
//! goes to apt as before.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;

use crate::desktop::PackageDriver;
use crate::lifecycle::Lifecycle;
use crate::packages::{
    ApprovedPackage, DebEntry, FailedPackage, Offer, OfferResult, OfferStatus, PackageStore,
    EVENT_REINSTALLED,
};
use crate::store::StoreError;

use super::tests::{fixture, key, names, Fx, AGENT, ALL_RETRIES, SETTLED, USER};
use super::Reinstaller;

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

#[tokio::test(start_paused = true)]
async fn apt_names_install_first_then_debs_and_no_deb_goes_through_apt() {
    let f = fixture();
    approve_debs(&f.packages, &["hello"]).await;
    let row = f.bring_up(&["htop"]).await;
    let calls = f.desktops.package_reinstalls();
    let order: Vec<&str> = calls.iter().map(|(op, _)| *op).collect();
    assert_eq!(order, vec![APT, DEBS]);
    assert_eq!(f.desktops.reinstalls(), vec![names(&["htop"])]);
    assert_eq!(f.desktops.deb_reinstalls(), vec![vec![deb("hello")]]);
    let result = f.offer(&row).await.result.unwrap();
    assert_eq!(result.installed, names(&["htop", "hello"]));
    assert_eq!(f.payloads(EVENT_REINSTALLED).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_missing_or_changed_deb_fails_with_its_reason_while_apt_installs() {
    let f = fixture();
    approve_debs(&f.packages, &["gone", "edited"]).await;
    f.desktops.script_deb("gone", "deb_missing");
    f.desktops.script_deb("edited", "deb_changed");
    let row = f.bring_up(&["htop"]).await;
    let result = f.offer(&row).await.result.unwrap();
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

#[tokio::test(start_paused = true)]
async fn answered_and_automatic_reinstalls_agree() {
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
    let answered = reinstall(&lc, &list, true).await;
    assert_eq!(auto, answered);
    assert_eq!(auto.installed, names(&["htop", "jq", "hello"]));
    assert_eq!(auto.failed, vec![failure("gone", "deb_missing")]);
}

#[tokio::test(start_paused = true)]
async fn debs_go_ten_at_a_time_and_busy_calls_are_retried() {
    let f = fixture();
    let list: Vec<String> = (0..11).map(|i| format!("deb{i}")).collect();
    let refs: Vec<&str> = list.iter().map(String::as_str).collect();
    approve_debs(&f.packages, &refs).await;
    f.desktops.busy_reinstalls(1);
    let row = f.bring_up(&[]).await;
    tokio::time::sleep(ALL_RETRIES).await;
    let sizes: Vec<usize> = f.desktops.deb_reinstalls().iter().map(Vec::len).collect();
    assert_eq!(sizes, vec![10, 1]);
    assert_eq!(f.offer(&row).await.result.unwrap().installed, list);
}
