//! Approved packages are recorded only by a first, clean `install_packages` execution.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;
use token_verify::input::input_of;

use super::store::{ApprovedPackage, DebEntry, Offer, OfferResult, PackageStore};
use super::PackagesMem;
use crate::clock::FakeClock;
use crate::control::{LockStore, MemLockStore};
use crate::desktop::{AgentOutput, FakeDesktopDriver};
use crate::driver::FakeDriver;
use crate::execute::{ActionRequest, ActionStore, Decision, MemActions};
use crate::lifecycle::Lifecycle;
use crate::memory::MemStore;
use crate::settings::Change;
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
    async fn approve_deb(&self, _: &str, _: &str, _: &DebEntry) -> Result<(), StoreError> {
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
    lifecycle_with(packages, output, Vec::new())
}

/// [`lifecycle`] whose desktop also reports `installed_debs` on every input.
fn lifecycle_with(
    packages: Arc<dyn PackageStore>,
    output: &str,
    installed_debs: Vec<DebEntry>,
) -> Arc<Lifecycle> {
    let store = Arc::new(MemStore::new());
    store.add_agent(USER, AGENT);
    let desktops = Arc::new(FakeDesktopDriver::new());
    desktops.set_output(AgentOutput {
        result: output.as_bytes().to_vec(),
        content_type: "application/json".into(),
        installed_debs,
    });
    let actions = Arc::new(MemActions::new());
    actions.add_decision(
        USER,
        DECISION,
        Decision {
            superseded: false,
            reason: None,
        },
    );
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

const ROOT: &str = "computer@1:exec_root";
const CLEAN: &str = r#"{"exit_code":0}"#;

fn deb() -> DebEntry {
    DebEntry {
        package: "hello".into(),
        version: "1.0".into(),
        path: "/home/agent/hello.deb".into(),
        sha256: "ab".repeat(32),
    }
}

fn root_args() -> Value {
    serde_json::json!({ "command": "dpkg -i hello.deb", "timeout_s": 5 })
}

/// Runs `tool_ref` on a lifecycle with root on, whose desktop reports one deb.
async fn run_with_deb(store: Arc<dyn PackageStore>, output: &str, tool_ref: &str) -> tonic::Code {
    let lc = lifecycle_with(store, output, vec![deb()]);
    let change = Change {
        root_enabled: true,
        ..Change::default()
    };
    lc.update_settings(USER, AGENT, &change).await.unwrap();
    let args = if tool_ref == INSTALL {
        install_args()
    } else {
        root_args()
    };
    run(&lc, tool_ref, &args).await
}

#[tokio::test]
async fn a_clean_exec_root_approves_each_reported_deb() {
    let store = Arc::new(PackagesMem::new());
    assert_eq!(
        run_with_deb(store.clone(), CLEAN, ROOT).await,
        tonic::Code::Ok
    );
    let rows = store.approved(USER).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].package, "hello");
    assert_eq!(rows[0].approved_by_agent, AGENT);
    assert_eq!(rows[0].deb.as_ref().unwrap().sha256, deb().sha256);
}

#[tokio::test]
async fn a_failed_exec_root_approves_no_deb() {
    let store = Arc::new(PackagesMem::new());
    let out = r#"{"exit_code":1}"#;
    assert_eq!(
        run_with_deb(store.clone(), out, ROOT).await,
        tonic::Code::Ok
    );
    assert_eq!(approved(&store).await, Vec::<String>::new());
}

#[tokio::test]
async fn only_exec_root_records_debs() {
    let store = Arc::new(PackagesMem::new());
    for tool in ["computer@1:exec", INSTALL] {
        assert_eq!(
            run_with_deb(store.clone(), CLEAN, tool).await,
            tonic::Code::Ok
        );
    }
    let rows = store.approved(USER).await.unwrap();
    assert!(rows.iter().all(|r| r.deb.is_none()), "no deb row: {rows:?}");
}

#[tokio::test]
async fn a_failed_deb_write_does_not_fail_exec_root() {
    let code = run_with_deb(Arc::new(FailingStore), CLEAN, ROOT).await;
    assert_eq!(code, tonic::Code::Ok);
}
