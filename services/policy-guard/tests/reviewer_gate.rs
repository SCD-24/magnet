//! The reviewer sub-agent end to end (DB-gated on `DATABASE_URL`), with a real `runtime.sub_agent`
//! row whose `review_id` is set: it never spawns and calls only its fixed read-only tool set, even
//! where its ceiling lists more, on the single and the batch path. An ordinary sub-agent with the
//! same ceiling keeps what its ceiling allows.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::sub_agent::{cleanup, spawn_request, tool_entry, tool_list, SubAgent};
use common::{connect, new_id, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::store::Store;
use serde_json::{json, Value};

/// Stage of every refusal here.
const HARD_RULES: &str = "hard_rules";
/// Refusal: a reviewer's spawn.
const NO_SPAWN: &str = "reviewer_no_spawn";
/// Refusal: a reviewer's tool ref outside its fixed set.
const TOOL_NOT_ALLOWED: &str = "reviewer_tool_not_allowed";
/// Refusal: a reviewer's exec that is not a safe run without network.
const EXEC_NOT_SAFE: &str = "reviewer_exec_not_safe";
/// Stage and reason of a spawn no hard rule, user rule or taint stops.
const SPAWN_ALLOW: (&str, &str) = ("grant", "spawn_allow");
/// Refusal: a review spawn asking for a tool action outside the reviewer's set.
const SPAWN_TOOLS: &str = "reviewer_spawn_tools";

/// A harness whose agents hold allow grants for `files`, `computer` and `plan`, with the
/// computer's internal destination, and a user's (top-level) task.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    let grants = ["files", "computer", "plan"].map(|t| (t.to_string(), GrantMode::Allow));
    h.principals.extra_grants.lock().unwrap().extend(grants);
    h.risk.computer_internal.store(true, SeqCst);
    Some((h, Seed::new(pool).await))
}

/// The ceiling `files [read, write]`, `computer [exec]`, `plan [show, record_review]`.
fn ceiling() -> String {
    tool_list(&[
        tool_entry("computer", &["exec"]),
        tool_entry("files", &["read", "write"]),
        tool_entry("plan", &["show", "record_review"]),
    ])
}

/// A running sub-agent of `top`'s task with [`ceiling`], started for a plan; a reviewer when
/// `review` is set.
async fn sub_agent(top: &Seed, review: bool) -> SubAgent {
    let sub = SubAgent::child_task(top, None).await;
    let review_id = review.then(new_id);
    sub.insert_linked(&ceiling(), Some(&new_id()), None, review_id.as_deref())
        .await;
    sub
}

/// A `TOOL_CALL` of `seed`'s task for `tool_ref` on `destination` with `args`.
fn tool_request(seed: &Seed, tool_ref: &str, destination: &str, args: &Value) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = tool_ref.into();
    req.destination = destination.into();
    req.arguments = serde_json::to_vec(args).unwrap();
    req.credential_handle = String::new();
    req
}

/// A `files@1:write` of `seed`'s task on `internal:files`.
fn files_write(seed: &Seed) -> ActionRequest {
    tool_request(
        seed,
        "files@1:write",
        "internal:files",
        &json!({"path": "a.txt"}),
    )
}

/// A `computer@1:exec` of `seed`'s task on `internal:computer` with `args`.
fn exec(seed: &Seed, args: &Value) -> ActionRequest {
    tool_request(seed, "computer@1:exec", "internal:computer", args)
}

/// A `SPAWN_SUBAGENT` of `seed`'s task asking for `files` `read`, inside the ceiling.
fn spawn(seed: &Seed) -> ActionRequest {
    spawn_request(seed, &tool_list(&[tool_entry("files", &["read"])]))
}

/// Proposes `req` on the single path as its own agent.
async fn propose(h: &Harness, req: ActionRequest) -> ActionOutcome {
    let caller = req.agent_id.clone();
    propose_action(&h.deps, &caller, req).await.unwrap()
}

/// The outcome, stage and reason of `out`.
fn verdict(out: &ActionOutcome) -> (Outcome, &str, &str) {
    (out.outcome(), out.stage.as_str(), out.reason.as_str())
}

/// The verdict of a BLOCK at stage `hard_rules` with `reason`.
fn blocked(reason: &str) -> (Outcome, &str, &str) {
    (Outcome::Block, HARD_RULES, reason)
}

#[tokio::test]
async fn a_reviewer_never_spawns_and_never_writes_even_inside_its_ceiling() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let reviewer = sub_agent(&top, true).await;
    let out = propose(&h, spawn(&reviewer.task)).await;
    assert_eq!(verdict(&out), blocked(NO_SPAWN));
    let out = propose(&h, files_write(&reviewer.task)).await;
    assert_eq!(verdict(&out), blocked(TOOL_NOT_ALLOWED));
    assert_eq!(h.dispatches(), 0);
    cleanup(&top).await;
}

#[tokio::test]
async fn a_reviewer_execs_only_a_safe_run_without_network() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let reviewer = sub_agent(&top, true).await;
    for args in [
        json!({"command": "ls", "cwd": "~/repo", "timeout_s": 30}),
        json!({"command": "ls", "cwd": "~/repo", "net": "registries", "safe": true, "timeout_s": 30}),
    ] {
        let out = propose(&h, exec(&reviewer.task, &args)).await;
        assert_eq!(verdict(&out), blocked(EXEC_NOT_SAFE), "{args}");
    }
    let safe = json!({"command": "ls", "cwd": "~/repo", "safe": true, "timeout_s": 30});
    let out = propose(&h, exec(&reviewer.task, &safe)).await;
    assert!(!out.reason.starts_with("reviewer_"), "{}", out.reason);
    cleanup(&top).await;
}

#[tokio::test]
async fn a_reviewer_records_its_review() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let reviewer = sub_agent(&top, true).await;
    let req = tool_request(
        &reviewer.task,
        "plan@1:record_review",
        "internal:plan",
        &json!({}),
    );
    let out = propose(&h, req).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    cleanup(&top).await;
}

#[tokio::test]
async fn a_reviewers_write_is_refused_on_the_batch_path_too() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let reviewer = sub_agent(&top, true).await;
    let actions = vec![files_write(&reviewer.task)];
    let out = propose_actions(&h.deps, &reviewer.task.agent, ActionBatch { actions })
        .await
        .unwrap();
    let [item] = out.results.as_slice() else {
        panic!("one result expected");
    };
    let Some(Item::Outcome(out)) = item.result.as_ref() else {
        panic!("an outcome expected");
    };
    assert_eq!(verdict(out), blocked(TOOL_NOT_ALLOWED));
    cleanup(&top).await;
}

#[tokio::test]
async fn an_ordinary_sub_agent_with_the_same_ceiling_still_writes_and_spawns() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let worker = sub_agent(&top, false).await;
    let out = propose(&h, files_write(&worker.task)).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    let out = propose(&h, spawn(&worker.task)).await;
    let (stage, reason) = SPAWN_ALLOW;
    assert_eq!(verdict(&out), (Outcome::Allow, stage, reason));
    cleanup(&top).await;
}

/// The tool entries of the reviewer's eight actions, plus `extra`.
fn reviewer_tools(extra: &[String]) -> String {
    let mut entries = vec![
        tool_entry("computer", &["exec"]),
        tool_entry("files", &["glob", "grep", "list", "read"]),
        tool_entry("plan", &["record_review", "show"]),
        tool_entry("skills", &["read"]),
    ];
    entries.extend_from_slice(extra);
    tool_list(&entries)
}

/// A `SPAWN_SUBAGENT` of `seed`'s task asking for `tools`, marked as a review spawn when
/// `review` is set.
fn review_spawn(seed: &Seed, tools: &str, review: bool) -> ActionRequest {
    let mut req = spawn_request(seed, tools);
    if review {
        let mut args: Value = serde_json::from_slice(&req.arguments).unwrap();
        args["review_id"] = json!(new_id());
        req.arguments = serde_json::to_vec(&args).unwrap();
    }
    req
}

#[tokio::test]
async fn a_review_spawn_from_a_lead_asks_only_for_the_reviewers_tools() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let skills = ("skills".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(skills);
    let tools = reviewer_tools(&[]);
    let plain = propose(&h, review_spawn(&top, &tools, false)).await;
    let review = propose(&h, review_spawn(&top, &tools, true)).await;
    assert_ne!(review.outcome(), Outcome::Block, "{}", review.reason);
    assert_eq!(verdict(&review), verdict(&plain));
    let tools = reviewer_tools(&[tool_entry("files", &["write"])]);
    let out = propose(&h, review_spawn(&top, &tools, true)).await;
    assert_eq!(verdict(&out), blocked(SPAWN_TOOLS));
    let write = tool_list(&[tool_entry("files", &["write"])]);
    let out = propose(&h, review_spawn(&top, &write, false)).await;
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    cleanup(&top).await;
}
