use std::sync::Arc;

use computer_runtime::clock::Clock;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS;
use computer_runtime::control::{LockStore, MemLockStore};
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::driver::FakeDriver;
use computer_runtime::execute::{
    hash_of, input_of, ActionRequest, ActionStore, Decision, MemActions, Outcome, EVENT_REFUSED,
};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::memory::MemStore;
use computer_runtime::programs::MemPrograms;
use computer_runtime::vm_programs::MemVmPrograms;
use exec_token::{mint_action, ActionClaims, KeySet, SigningKey, AUDIENCE_AGENT_COMPUTER};
use guard_proto::guard::v1::KeySet as ProtoKeySet;
use serde_json::{json, Value};
use token_verify::keys::KeyState;

use super::{Fixture, TimedFixture, AGENT, IMAGE, T0, USER};

pub const DECISION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
pub const REQUEST: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
pub const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
pub const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC3";
pub const TOOL: &str = "computer@1:click";
pub const TOKEN_KID: &str = "test-guard";
pub const TOKEN_TTL: i64 = 60;

pub struct Env<F> {
    pub f: F,
    pub desktops: Arc<FakeDesktopDriver>,
    pub actions: Arc<MemActions>,
    pub locks: Arc<MemLockStore>,
    pub programs: Arc<MemPrograms>,
    pub vm_programs: Arc<MemVmPrograms>,
    pub lifecycle: Arc<Lifecycle>,
}

pub fn args() -> Value {
    json!({ "button": "1" })
}

pub fn decision() -> Decision {
    Decision {
        superseded: false,
        reason: None,
    }
}

pub fn request() -> ActionRequest {
    signed_request(&Call::click())
}

pub fn token_key() -> SigningKey {
    SigningKey::from_secret_bytes(TOKEN_KID, &[9u8; 32]).unwrap()
}

pub fn token_keys() -> Arc<KeyState> {
    let mut set = KeySet::new();
    assert!(set.insert(TOKEN_KID, &token_key().public_key_bytes(), 0, u64::MAX));
    let state = KeyState::new();
    state.replace(set, ProtoKeySet::default());
    Arc::new(state)
}

#[derive(Debug, Clone)]
pub struct Call {
    pub decision_id: String,
    pub request_id: String,
    pub task_id: String,
    pub user_id: String,
    pub agent_id: String,
    pub tool_ref: String,
    pub destination: String,
    pub credential_handle: String,
    pub arguments: Value,
    pub iat: i64,
}

impl Call {
    pub fn click() -> Self {
        Self {
            decision_id: DECISION.into(),
            request_id: REQUEST.into(),
            task_id: TASK.into(),
            user_id: USER.into(),
            agent_id: AGENT.into(),
            tool_ref: TOOL.into(),
            destination: String::new(),
            credential_handle: String::new(),
            arguments: args(),
            iat: T0,
        }
    }

    pub fn hash(&self) -> [u8; 32] {
        hash_of(
            &self.user_id,
            &self.agent_id,
            &self.task_id,
            &self.tool_ref,
            &self.destination,
            &self.credential_handle,
            &self.arguments,
        )
    }

    pub fn token(&self) -> String {
        self.token_signed_by(&token_key())
    }

    pub fn token_signed_by(&self, key: &SigningKey) -> String {
        let iat = u64::try_from(self.iat).unwrap();
        let claims = ActionClaims {
            jti: format!("jti-{}", self.decision_id),
            iss: "policy-guard".into(),
            aud: AUDIENCE_AGENT_COMPUTER.into(),
            sub: self.agent_id.clone(),
            uid: self.user_id.clone(),
            tid: self.task_id.clone(),
            rid: self.request_id.clone(),
            did: self.decision_id.clone(),
            tool: self.tool_ref.clone(),
            ah: hex::encode(self.hash()),
            iat,
            exp: iat + u64::try_from(TOKEN_TTL).unwrap(),
            una: false,
        };
        mint_action(key, &claims).unwrap()
    }
}

pub fn signed_request(call: &Call) -> ActionRequest {
    ActionRequest {
        decision_id: call.decision_id.clone(),
        request_id: call.request_id.clone(),
        task_id: call.task_id.clone(),
        user_id: call.user_id.clone(),
        agent_id: call.agent_id.clone(),
        tool_ref: call.tool_ref.clone(),
        action_hash: call.hash(),
        token_expired: false,
        execution_token: call.token(),
        arguments: action_hash::canonicalize(&call.arguments),
        destination: call.destination.clone(),
        credential_handle: call.credential_handle.clone(),
    }
}

pub fn env() -> Env<Fixture> {
    let f = Fixture::new();
    let (store, driver, clock) = (f.store.clone(), f.driver.clone(), f.clock.clone());
    build(f, &store, &driver, clock, DEFAULT_VM_CLAIM_TIMEOUT_SECS)
}

pub fn timed_env(secs: i64) -> Env<TimedFixture> {
    let f = TimedFixture::with_claim_timeout(secs);
    let (store, driver, clock) = (f.store.clone(), f.driver.clone(), f.clock.clone());
    build(f, &store, &driver, clock, secs)
}

fn build<F>(
    f: F,
    store: &Arc<MemStore>,
    driver: &Arc<FakeDriver>,
    clock: Arc<dyn Clock>,
    claim_timeout: i64,
) -> Env<F> {
    let desktops = Arc::new(FakeDesktopDriver::new());
    let actions = Arc::new(MemActions::new());
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    actions.add_decision(USER, DECISION, decision());
    let programs = Arc::new(MemPrograms::new(store.clone()));
    let vm_programs = Arc::new(MemVmPrograms::new());
    let lifecycle = Arc::new(
        Lifecycle::new(store.clone(), driver.clone(), clock, IMAGE.into())
            .with_settings(store.clone())
            .with_desktops(desktops.clone())
            .with_locks(locks.clone() as Arc<dyn LockStore>)
            .with_actions(actions.clone() as Arc<dyn ActionStore>)
            .with_programs(programs.clone())
            .with_vm_programs(vm_programs.clone())
            .with_claim_timeout(claim_timeout),
    );
    Env {
        f,
        desktops,
        actions,
        locks,
        programs,
        vm_programs,
        lifecycle,
    }
}

#[allow(clippy::result_large_err)]
pub async fn run_outcome<F>(e: &Env<F>, req: &ActionRequest) -> Result<Outcome, tonic::Status> {
    let input = input_of(TOOL, &args()).unwrap();
    e.lifecycle.execute_action(req, &input).await
}

#[allow(clippy::result_large_err)]
pub async fn run<F>(e: &Env<F>, req: &ActionRequest) -> Result<(), tonic::Status> {
    run_outcome(e, req).await.map(|_| ())
}

#[allow(clippy::result_large_err)]
pub async fn run_tool<F>(
    e: &Env<F>,
    tool_ref: &str,
    arguments: Value,
) -> Result<Outcome, tonic::Status> {
    run_tool_decided(e, tool_ref, arguments, decision()).await
}

#[allow(clippy::result_large_err)]
pub async fn run_tool_decided<F>(
    e: &Env<F>,
    tool_ref: &str,
    arguments: Value,
    decision: Decision,
) -> Result<Outcome, tonic::Status> {
    let decision_id = ulid::Ulid::generate().to_string();
    e.actions.add_decision(USER, &decision_id, decision);
    let input = input_of(tool_ref, &arguments).unwrap();
    let call = Call {
        decision_id,
        tool_ref: tool_ref.into(),
        arguments,
        ..Call::click()
    };
    e.lifecycle
        .execute_action(&signed_request(&call), &input)
        .await
}

pub async fn start_web<F>(e: &Env<F>) {
    let args = json!({ "name": "web", "command": "python3 -m http.server" });
    run_tool(e, "computer@1:start_program", args).await.unwrap();
}

pub fn refusal<F>(e: &Env<F>) -> Vec<String> {
    e.actions
        .events()
        .iter()
        .filter(|ev| ev.event_type == EVENT_REFUSED)
        .map(|ev| ev.payload["reason"].as_str().unwrap().to_string())
        .collect()
}
