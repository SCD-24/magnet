mod access;
mod attachment;
mod decisions;
mod edit;
mod parse;
mod read;
mod search;
mod write;

use std::sync::Mutex;

use super::*;
use crate::clock::FakeClock;
use crate::control::{Action as ControlAction, MemLockStore};
use crate::execute::{
    hash_of, Decision, MemActions, EVENT_EXECUTED, EVENT_REFUSED, EVENT_TOOL_OUTCOME,
};
use crate::settings::MemSettings;

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
const T0: i64 = 1_700_000_000;

struct Env {
    svc: FileActions,
    actions: Arc<MemActions>,
    files: Arc<MemFiles>,
    objects: Arc<MemObjects>,
    control: Arc<Control>,
    settings: Arc<MemSettings>,
    n: Mutex<u32>,
}

/// A control service over an in-memory lock store in which `USER` owns `AGENT`.
fn control() -> Arc<Control> {
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    Arc::new(Control::new(locks, Arc::new(FakeClock::new(T0))))
}

fn env_with(agent_quota: i64) -> Env {
    let actions = Arc::new(MemActions::new());
    let files = Arc::new(MemFiles::new());
    let objects = Arc::new(MemObjects::new());
    let control = control();
    let settings = Arc::new(MemSettings::default());
    let svc = FileActions::new(
        actions.clone(),
        files.clone(),
        Some(objects.clone()),
        control.clone(),
        Arc::new(FakeClock::new(T0)),
        settings.clone(),
        FileLimits {
            agent_quota,
            user_quota: i64::MAX,
        },
    );
    Env {
        svc,
        actions,
        files,
        objects,
        control,
        settings,
        n: Mutex::new(0),
    }
}

fn env() -> Env {
    env_with(100 * 1024 * 1024)
}

impl Env {
    /// A request whose decision allows exactly `tool` with `args`.
    fn request(&self, tool: &str, args: &Value) -> ActionRequest {
        let mut n = self.n.lock().unwrap();
        *n += 1;
        let ulid = |p: &str| format!("{p}{:0>25}", *n);
        let (decision_id, request_id) = (ulid("D"), ulid("R"));
        let tool_ref = format!("{TOOL_PREFIX}{tool}");
        let action_hash = hash_of(USER, AGENT, TASK, &tool_ref, "internal:files", "", args);
        let req = ActionRequest {
            decision_id: decision_id.clone(),
            request_id,
            task_id: TASK.into(),
            user_id: USER.into(),
            agent_id: AGENT.into(),
            tool_ref: tool_ref.clone(),
            action_hash,
            token_expired: false,
            execution_token: String::new(),
            arguments: action_hash::canonicalize(args),
            destination: "internal:files".into(),
            credential_handle: String::new(),
        };
        self.actions.add_decision(
            USER,
            &decision_id,
            Decision {
                superseded: false,
                reason: None,
            },
        );
        req
    }

    async fn call(&self, tool: &str, args: Value) -> Value {
        let req = self.request(tool, &args);
        let action = action_of(&req.tool_ref, &args).expect("a valid call");
        match self.svc.execute(&req, &action).await.unwrap() {
            FileOutcome::Result(v) => v,
            FileOutcome::Replayed(s) => panic!("unexpected replay {s}"),
        }
    }
}
