//! Approved packages are recorded only by a first, clean `install_packages` execution.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;
use token_verify::input::input_of;

use super::store::{ApprovedPackage, Offer, OfferResult, PackageStore};
use super::PackagesMem;
use crate::clock::FakeClock;
use crate::control::{LockStore, MemLockStore};
use crate::desktop::{AgentOutput, FakeDesktopDriver};
use crate::driver::FakeDriver;
use crate::execute::{ActionRequest, ActionStore, Decision, MemActions};
use crate::lifecycle::Lifecycle;
use crate::memory::MemStore;
use crate::store::StoreError;

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const DECISION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
const START: i64 = 1_000_000;

/// A store whose approvals always fail; the rest of the trait is never reached.
struct FailingStore;

#[async_trait]
impl PackageStore for FailingStore {
    async fn approve(&self, _: &str, _: &str, _: &[String]) -> Result<(), StoreError> {
        Err(StoreError::Backend("down".into()))
    }
    async fn approved(&self, _: &str) -> Result<Vec<ApprovedPackage>, StoreError> {
        unreachable!()
    }
    async fn forget(&self, _: &str, _: &str) -> Result<bool, StoreError> {
        unreachable!()
    }
    async fn open_offer(
        &self,
        _: &str,
        _: &str,
        _: &[String],
    ) -> Result<Option<Offer>, StoreError> {
        unreachable!()
    }
    async fn offer_for_vm(&self, _: &str, _: &str) -> Result<Option<Offer>, StoreError> {
        unreachable!()
    }
    async fn start_offer(&self, _: &str, _: &str) -> Result<Option<Offer>, StoreError> {
        unreachable!()
    }
    async fn finish_offer(&self, _: &str, _: &str, _: &OfferResult) -> Result<bool, StoreError> {
        unreachable!()
    }
    async fn auto_reinstall(&self, _: &str) -> Result<bool, StoreError> {
        unreachable!()
    }
    async fn set_auto_reinstall(&self, _: &str, _: bool) -> Result<(), StoreError> {
        unreachable!()
    }
    async fn append_event(&self, _: &str, _: &str, _: &str, _: &Value) -> Result<(), StoreError> {
        unreachable!()
    }
}

/// A lifecycle over in-memory fakes whose desktop answers `output` to every input.
fn lifecycle(packages: Arc<dyn PackageStore>, output: &str) -> Arc<Lifecycle> {
    let store = Arc::new(MemStore::new());
    store.add_agent(USER, AGENT);
    let desktops = Arc::new(FakeDesktopDriver::new());
    desktops.set_output(AgentOutput {
        result: output.as_bytes().to_vec(),
        content_type: "application/json".into(),
    });
    let actions = Arc::new(MemActions::new());
    actions.add_decision(USER, DECISION, Decision { superseded: false });
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    Arc::new(
        Lifecycle::new(
            store.clone(),
            Arc::new(FakeDriver::new()),
            Arc::new(FakeClock::new(START)),
            "img-1".into(),
        )
        .with_settings(store)
        .with_desktops(desktops)
        .with_locks(locks as Arc<dyn LockStore>)
        .with_actions(actions as Arc<dyn ActionStore>)
        .with_packages(packages),
    )
}

fn request(tool_ref: &str) -> ActionRequest {
    ActionRequest {
        decision_id: DECISION.into(),
        request_id: String::new(),
        task_id: String::new(),
        user_id: USER.into(),
        agent_id: AGENT.into(),
        tool_ref: tool_ref.into(),
        action_hash: [0; 32],
        token_expired: false,
        execution_token: String::new(),
        arguments: Vec::new(),
        destination: String::new(),
        credential_handle: String::new(),
    }
}

/// Executes `tool_ref` with `arguments` on `lc`, returning the action's status code.
async fn run(lc: &Arc<Lifecycle>, tool_ref: &str, arguments: &Value) -> tonic::Code {
    let input = input_of(tool_ref, arguments).unwrap();
    match lc.execute_action(&request(tool_ref), &input).await {
        Ok(_) => tonic::Code::Ok,
        Err(e) => e.code(),
    }
}

fn install_args() -> Value {
    serde_json::json!({ "packages": ["htop", "jq"] })
}

async fn approved(store: &PackagesMem) -> Vec<String> {
    let rows = store.approved(USER).await.unwrap();
    rows.into_iter().map(|r| r.package).collect()
}

const INSTALL: &str = "computer@1:install_packages";

#[tokio::test]
async fn a_clean_install_approves_the_requested_names() {
    let store = Arc::new(PackagesMem::new());
    let lc = lifecycle(
        store.clone(),
        r#"{"installed":["htop","libc"],"exit_code":0}"#,
    );
    assert_eq!(run(&lc, INSTALL, &install_args()).await, tonic::Code::Ok);
    assert_eq!(approved(&store).await, ["htop", "jq"]);
}

#[tokio::test]
async fn a_failed_install_approves_nothing() {
    let store = Arc::new(PackagesMem::new());
    let lc = lifecycle(store.clone(), r#"{"installed":[],"exit_code":100}"#);
    assert_eq!(run(&lc, INSTALL, &install_args()).await, tonic::Code::Ok);
    assert_eq!(approved(&store).await, Vec::<String>::new());
}

#[tokio::test]
async fn other_kinds_approve_nothing() {
    let store = Arc::new(PackagesMem::new());
    let lc = lifecycle(store.clone(), r#"{"exit_code":0}"#);
    let click = serde_json::json!({ "button": "1" });
    assert_eq!(run(&lc, "computer@1:click", &click).await, tonic::Code::Ok);
    assert_eq!(approved(&store).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_replay_approves_nothing_again() {
    let store = Arc::new(PackagesMem::new());
    let lc = lifecycle(store.clone(), r#"{"installed":[],"exit_code":0}"#);
    assert_eq!(run(&lc, INSTALL, &install_args()).await, tonic::Code::Ok);
    store.forget(USER, "htop").await.unwrap();
    assert_eq!(run(&lc, INSTALL, &install_args()).await, tonic::Code::Ok);
    assert_eq!(approved(&store).await, ["jq"]);
}

#[tokio::test]
async fn a_failed_write_does_not_fail_the_action() {
    let lc = lifecycle(Arc::new(FailingStore), r#"{"installed":[],"exit_code":0}"#);
    assert_eq!(run(&lc, INSTALL, &install_args()).await, tonic::Code::Ok);
}
