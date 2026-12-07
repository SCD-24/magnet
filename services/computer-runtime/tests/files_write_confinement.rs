//! `files@1:write` through the public `FileActions` executor: whatever path a (tainted) call names,
//! the only rows it can create live under `agents/<agent_id>/` or, with a leading `/`, under
//! `rooms/<room_id>/` of a room the agent is a member of (never the shared root, another agent's
//! folder or `uploads/`). The Guard does not read the path
//! (`policy-guard/tests/handoff_lift_followups.rs`), so this executor is the layer that confines it.

use std::sync::Arc;

use computer_runtime::clock::FakeClock;
use computer_runtime::control::{Control, MemLockStore};
use computer_runtime::execute::{hash_of, ActionRequest, Decision, MemActions};
use computer_runtime::files::{
    action_of, FileActions, FileLimits, FileOutcome, MemFiles, MemObjects, PATH_OUTSIDE,
};
use computer_runtime::settings::MemSettings;
use serde_json::{json, Value};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
const TOOL: &str = "files@1:write";
const ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";

struct Env {
    svc: FileActions,
    actions: Arc<MemActions>,
    files: Arc<MemFiles>,
    objects: Arc<MemObjects>,
}

fn env() -> Env {
    let actions = Arc::new(MemActions::new());
    let files = Arc::new(MemFiles::new());
    let objects = Arc::new(MemObjects::new());
    let locks = Arc::new(MemLockStore::new());
    locks.add_agent(USER, AGENT);
    let clock = Arc::new(FakeClock::new(1_700_000_000));
    let svc = FileActions::new(
        actions.clone(),
        files.clone(),
        Some(objects.clone()),
        Arc::new(Control::new(locks, clock.clone())),
        clock,
        Arc::new(MemSettings::default()),
        FileLimits {
            agent_quota: i64::MAX,
            user_quota: i64::MAX,
        },
    );
    Env {
        svc,
        actions,
        files,
        objects,
    }
}

impl Env {
    async fn write(&self, n: usize, path: &str) -> Value {
        let args = json!({"path": path, "content": "x"});
        let (decision_id, request_id) = (format!("D{n:0>25}"), format!("R{n:0>25}"));
        let req = ActionRequest {
            decision_id: decision_id.clone(),
            request_id,
            task_id: TASK.into(),
            user_id: USER.into(),
            agent_id: AGENT.into(),
            tool_ref: TOOL.into(),
            action_hash: hash_of(USER, AGENT, TASK, TOOL, "internal:files", "", &args),
            token_expired: false,
            execution_token: String::new(),
            arguments: action_hash::canonicalize(&args),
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
        let action = action_of(TOOL, &args).expect("a valid call");
        match self.svc.execute(&req, &action).await.unwrap() {
            FileOutcome::Result(v) => v,
            FileOutcome::Replayed(s) => panic!("unexpected replay {s}"),
        }
    }
}

#[tokio::test]
async fn a_write_never_reaches_the_root_another_agents_folder_or_the_reserved_uploads() {
    let e = env();
    let outside = [
        "/uploads/x",
        "/agents/01ARZ3NDEKTSV4RRFFQ69G5FAX/x",
        "/../x",
        "../01ARZ3NDEKTSV4RRFFQ69G5FAX/x",
        "../../uploads/x",
        "/shared/x",
        "/etc/passwd",
        "/rooms/01ARZ3NDEKTSV4RRFFQ69G5FB3/x",
    ];
    for (n, path) in outside.into_iter().enumerate() {
        let got = e.write(n, path).await;
        assert_eq!(got["error"], PATH_OUTSIDE, "write {path}");
    }
    assert_eq!(e.files.files_of(USER).len(), 0);
    assert!(e.objects.is_empty());
}

#[tokio::test]
async fn a_relative_shared_or_uploads_name_is_a_folder_inside_the_agents_own_folder() {
    let e = env();
    for (n, path) in ["shared/x", "uploads/x"].into_iter().enumerate() {
        let got = e.write(100 + n, path).await;
        assert_eq!(got["path"], path);
    }
    let stored: Vec<String> = e.files.files_of(USER).into_iter().map(|f| f.path).collect();
    assert_eq!(
        stored,
        [
            format!("agents/{AGENT}/shared/x"),
            format!("agents/{AGENT}/uploads/x")
        ]
    );
    assert!(stored
        .iter()
        .all(|p| !p.contains(OTHER_AGENT) && p.starts_with(&format!("agents/{AGENT}/"))));
}

#[tokio::test]
async fn a_leading_slash_write_lands_only_in_a_member_room() {
    let e = env();
    e.files.rooms().join(USER, AGENT, ROOM);
    let path = format!("/rooms/{ROOM}/x");
    assert_eq!(e.write(200, &path).await["path"], path);
    let stored: Vec<String> = e.files.files_of(USER).into_iter().map(|f| f.path).collect();
    assert_eq!(stored, [format!("rooms/{ROOM}/x")]);
}
