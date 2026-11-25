//! The offer check after a bring-up, over the in-memory lifecycle.

use serde_json::Value;

use super::*;
use crate::clock::FakeClock;
use crate::desktop::FakeDesktopDriver;
use crate::driver::FakeDriver;
use crate::lifecycle::Lifecycle;
use crate::machine::VmKind;
use crate::memory::MemStore;
use crate::packages::{OfferStatus, PackagesMem};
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

/// The in-memory lifecycle, with the user's `auto_reinstall` switch off: these tests cover
/// the offer that waits for an answer (the automatic one is in `packages_reinstall_tests`).
async fn fixture() -> Fx {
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
    packages.set_auto_reinstall(USER, false).await.unwrap();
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

    /// Approves a local `.deb` of `name` from the agent's home.
    async fn approve_deb(&self, name: &str) {
        let entry = crate::packages::DebEntry {
            package: name.to_owned(),
            version: "1.0-1".into(),
            path: format!("/home/agent-x/dl/{name}.deb"),
            sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".into(),
        };
        self.packages
            .approve_deb(USER, AGENT, &entry)
            .await
            .unwrap();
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
    let f = fixture().await;
    f.approve(&["htop", "jq"]).await;
    f.approve_deb("hello").await;
    f.desktops.set_installed(&["jq"]);
    let row = f.lc.ensure_running(&key()).await.unwrap();
    tokio::time::sleep(SETTLED).await;
    let offer = f
        .packages
        .offer_for_vm(USER, &row.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        offer.packages,
        vec!["htop".to_string(), "hello".to_string()]
    );
    let checked = vec!["htop".to_string(), "jq".to_string(), "hello".to_string()];
    assert_eq!(
        f.desktops.package_checks(),
        vec![checked],
        "debs are checked by name"
    );
    let packages = ["htop", "hello"];
    let payload = json!({ "vm_id": row.id, "offer_id": offer.id, "packages": packages });
    assert_eq!(f.opened(), vec![payload]);
}

#[tokio::test(start_paused = true)]
async fn a_reset_offers_the_missing_packages() {
    let f = fixture().await;
    f.start_then_approve(&["htop"]).await;
    f.lc.reset(&key()).await.unwrap();
    f.lc.ensure_running(&key()).await.unwrap();
    tokio::time::sleep(SETTLED).await;
    assert_eq!(f.opened().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_restore_offers_the_missing_packages_but_a_resume_does_not() {
    let f = fixture().await;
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
    let f = fixture().await;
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
    let f = fixture().await;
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
    let f = fixture().await;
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
    let f = fixture().await;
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

/// #925: a missing local `.deb` is never reinstalled without an answer, whatever the switch
/// says: the offer opens, stays pending and nothing is sent to the daemon.
#[tokio::test(start_paused = true)]
async fn a_missing_deb_waits_for_an_answer_even_with_auto_reinstall_on() {
    let f = fixture().await;
    f.packages.set_auto_reinstall(USER, true).await.unwrap();
    f.start_then_approve(&["htop"]).await;
    f.approve_deb("hello").await;
    f.lc.reset(&key()).await.unwrap();
    f.lc.ensure_running(&key()).await.unwrap();
    tokio::time::sleep(SETTLED).await;
    let row = f.lc.store.get(&key()).await.unwrap().unwrap();
    let offer = f
        .packages
        .offer_for_vm(USER, &row.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(offer.status, OfferStatus::Pending);
    assert_eq!(
        offer.packages,
        vec!["htop".to_string(), "hello".to_string()]
    );
    assert!(
        f.desktops.package_reinstalls().is_empty(),
        "something was sent"
    );
    let payload = json!({ "vm_id": row.id, "offer_id": offer.id, "packages": offer.packages });
    assert_eq!(f.opened(), vec![payload], "the offer is not marked auto");
    assert!(!row.root_tainted, "nothing ran as root");
}

/// #925: the switch still reinstalls apt names on its own when no deb is missing.
#[tokio::test(start_paused = true)]
async fn apt_names_still_reinstall_on_their_own_when_only_a_present_deb_is_approved() {
    let f = fixture().await;
    f.packages.set_auto_reinstall(USER, true).await.unwrap();
    f.start_then_approve(&["htop"]).await;
    f.approve_deb("hello").await;
    f.desktops.set_installed(&["hello"]);
    f.lc.reset(&key()).await.unwrap();
    f.lc.ensure_running(&key()).await.unwrap();
    tokio::time::sleep(SETTLED).await;
    assert_eq!(f.desktops.reinstalls(), vec![vec!["htop".to_string()]]);
    assert!(f.desktops.deb_reinstalls().is_empty(), "a deb was sent");
    let opened = f.opened();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0]["auto"], json!(true));
}
