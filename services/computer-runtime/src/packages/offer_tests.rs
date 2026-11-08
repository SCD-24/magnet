//! The offer check after a bring-up, over the in-memory lifecycle.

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
