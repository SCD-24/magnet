//! The package RPCs of the user's shared VM, named by the user alone: they list and answer as
//! the agent-keyed RPCs do for a shared agent, and never reach another VM's offer.

use tonic::Code;

use super::*;
use crate::clock::FakeClock;
use crate::desktop::FakeDesktopDriver;
use crate::driver::FakeDriver;
use crate::lifecycle::Lifecycle;
use crate::memory::MemStore;
use crate::packages::PackagesMem;
use crate::settings::{shared_vm, Change, Settings, SettingsStore};
use crate::size::SizeFailure;

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const START: i64 = 1_000_000;
/// Long enough for a bring-up and its package check to settle (virtual time).
const SETTLED: Duration = Duration::from_secs(5);

struct Fx {
    svc: ComputerService,
    lc: Arc<Lifecycle>,
    packages: Arc<PackagesMem>,
}

fn fixture() -> Fx {
    let packages = Arc::new(PackagesMem::new());
    let store = Arc::new(MemStore::new());
    store.add_agent(USER, AGENT);
    let lc = Lifecycle::new(
        store.clone(),
        Arc::new(FakeDriver::new()),
        Arc::new(FakeClock::new(START)),
        "img-1".into(),
    )
    .with_settings(store)
    .with_desktops(Arc::new(FakeDesktopDriver::new()))
    .with_packages(packages.clone());
    let lc = Arc::new(lc);
    Fx {
        svc: ComputerService::new(lc.clone()),
        lc,
        packages,
    }
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|&n| n.to_owned()).collect()
}

/// An answer of `USER` to `offer_id`, as `AnswerSharedOffer` builds it (no agent).
fn shared_answer(offer_id: &str, reinstall: &[&str]) -> AnswerOfferRequest {
    AnswerOfferRequest {
        user_id: USER.into(),
        agent_id: String::new(),
        offer_id: offer_id.into(),
        reinstall: names(reinstall),
        forget: Vec::new(),
    }
}

impl Fx {
    /// Starts the VM `key`, approves `htop` and `jq` and opens an offer of both for the VM.
    async fn offer_on(&self, key: &VmKey) -> Offer {
        let row = self.lc.ensure_running(key).await.unwrap();
        tokio::time::sleep(SETTLED).await;
        let both = names(&["htop", "jq"]);
        self.packages.approve(USER, AGENT, &both).await.unwrap();
        let open = self.packages.open_offer(USER, &row.id, &both);
        open.await.unwrap().unwrap()
    }

    async fn status(&self, offer: &Offer) -> OfferStatus {
        let latest = self.packages.offer_for_vm(USER, &offer.vm_id).await;
        latest.unwrap().unwrap().status
    }

    /// Makes `AGENT` isolated, so its desktop lives on a VM of its own.
    async fn isolate(&self) {
        let isolated = Change {
            isolated: true,
            ..Change::default()
        };
        self.lc
            .update_settings(USER, AGENT, &isolated)
            .await
            .unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn the_shared_list_is_the_list_of_a_shared_agent() {
    let f = fixture();
    let offer = f.offer_on(&shared_vm(USER)).await;
    let by_user = f.svc.package_list_of(&shared_vm(USER)).await.unwrap();
    let by_agent = f.svc.package_list(USER, AGENT).await.unwrap();
    assert_eq!(by_user, by_agent);
    assert_eq!(by_user.offer.unwrap().id, offer.id);
    assert!(by_user.shared);
}

#[tokio::test(start_paused = true)]
async fn the_shared_list_names_the_shared_vm_even_when_the_agent_is_isolated() {
    let f = fixture();
    let offer = f.offer_on(&shared_vm(USER)).await;
    f.isolate().await;
    let by_user = f.svc.package_list_of(&shared_vm(USER)).await.unwrap();
    assert_eq!(by_user.offer.unwrap().id, offer.id);
    assert!(by_user.shared);
    let by_agent = f.svc.package_list(USER, AGENT).await.unwrap();
    assert_eq!((by_agent.offer, by_agent.shared), (None, false));
}

#[tokio::test(start_paused = true)]
async fn a_shared_answer_answers_the_shared_vms_offer() {
    let f = fixture();
    let offer = f.offer_on(&shared_vm(USER)).await;
    let answered = f
        .svc
        .answer_detached(&shared_vm(USER), &shared_answer(&offer.id, &[]))
        .await
        .unwrap();
    assert_eq!(answered.status, OfferStatus::Done.as_str());
    assert_eq!(f.status(&offer).await, OfferStatus::Done);
}

#[tokio::test(start_paused = true)]
async fn a_shared_answer_refuses_names_outside_the_offer_as_the_agent_answer_does() {
    let f = fixture();
    let offer = f.offer_on(&shared_vm(USER)).await;
    let r = shared_answer(&offer.id, &["vim"]);
    let err = f.svc.answer_detached(&shared_vm(USER), &r).await;
    assert_eq!(err.unwrap_err().code(), Code::InvalidArgument);
    assert_eq!(f.status(&offer).await, OfferStatus::Pending);
}

#[tokio::test(start_paused = true)]
async fn an_isolated_vms_offer_is_not_answered_through_the_shared_vm() {
    let f = fixture();
    f.lc.ensure_running(&shared_vm(USER)).await.unwrap();
    f.isolate().await;
    let key = f.lc.place(USER, AGENT).await.unwrap().key;
    let offer = f.offer_on(&key).await;
    let r = shared_answer(&offer.id, &[]);
    let err = f
        .svc
        .answer_detached(&shared_vm(USER), &r)
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::NotFound, "offer_not_found")
    );
    assert_eq!(f.status(&offer).await, OfferStatus::Pending);
}

/// A settings source that always fails.
struct BrokenSettings;

#[async_trait::async_trait]
impl SettingsStore for BrokenSettings {
    async fn get(&self, _: &str, _: &str) -> Result<Settings, StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }

    async fn save(
        &self,
        _: &str,
        _: &str,
        _: &Change,
        _: i64,
    ) -> Result<Option<Settings>, StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }

    async fn set_size_failure(
        &self,
        _: &str,
        _: &str,
        _: Option<SizeFailure>,
    ) -> Result<(), StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }

    async fn shared_root_agents(&self, _: &str) -> Result<Vec<String>, StoreError> {
        Err(StoreError::Backend("settings down".into()))
    }
}

#[tokio::test]
async fn the_agent_rpcs_answer_a_missing_package_store_before_reading_the_settings() {
    let lc = Lifecycle::new(
        Arc::new(MemStore::new()),
        Arc::new(FakeDriver::new()),
        Arc::new(FakeClock::new(START)),
        "img-1".into(),
    )
    .with_settings(Arc::new(BrokenSettings));
    let svc = ComputerService::new(Arc::new(lc));
    let unavailable = (Code::Unavailable, "packages_unavailable");
    let list = svc.package_list(USER, AGENT).await.unwrap_err();
    assert_eq!((list.code(), list.message()), unavailable);
    let mut r = shared_answer("01ARZ3NDEKTSV4RRFFQ69G5FB0", &[]);
    r.agent_id = AGENT.into();
    let answer = svc.answer(&r, BUSY_BASE_DELAY).await.unwrap_err();
    assert_eq!((answer.code(), answer.message()), unavailable);
}
