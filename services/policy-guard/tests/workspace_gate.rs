//! The working-folder rule end to end (DB-gated on `DATABASE_URL`), with a real `runtime.sub_agent`
//! row whose isolation is `workspace`: of the `files` and `computer` tools it calls only the fixed
//! list, inside its folder, and spawns only sub-agents that get a folder of their own, on the
//! single and the batch path. An ordinary sub-agent with the same ceiling and a lead are judged as
//! before. A spawn's `repo` follows the one repo rule.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::sub_agent::{
    cleanup, spawn_request, spawn_request_with_repo, tool_entry, tool_list, SubAgent,
};
use common::{connect, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::store::Store;
use serde_json::{json, Value};

/// Stage of every refusal here.
const HARD_RULES: &str = "hard_rules";
/// Leading characters of every reason of the working-folder rule.
const RULE_PREFIX: &str = "workspace_";
/// Refusal: a home write outside the folder.
const OUTSIDE: &str = "workspace_outside";
/// Refusal: an exec whose cwd is not inside the folder.
const CWD_REQUIRED: &str = "workspace_cwd_required";
/// Refusal: a `files` or `computer` action outside the fixed list.
const REFUSED: &str = "workspace_refused";
/// Refusal: a spawn of a sub-agent that would share the files.
const SPAWN_SHARED: &str = "workspace_spawn_shared";
/// Refusal: a spawn whose `repo` breaks the one repo rule.
const SPAWN_ARGUMENTS: &str = "spawn_arguments_invalid";
/// A repository in the home, outside every working folder.
const REPO: &str = "~/proj";

/// A harness whose agents hold allow grants for `files` and `computer`, with the computer's
/// internal destination, and a user's (top-level) task.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    let grants = ["files", "computer"].map(|t| (t.to_string(), GrantMode::Allow));
    h.principals.extra_grants.lock().unwrap().extend(grants);
    h.risk.computer_internal.store(true, SeqCst);
    Some((h, Seed::new(pool).await))
}

/// The ceiling `computer [exec, start_program]`, `files [read, write]`.
fn ceiling() -> String {
    tool_list(&[
        tool_entry("computer", &["exec", "start_program"]),
        tool_entry("files", &["read", "write"]),
    ])
}

/// The working folder of `sub`, as the runtime records it.
fn folder(sub: &SubAgent) -> String {
    format!("~/.sub-agents/{}", sub.id)
}

/// A running sub-agent of `top`'s task with [`ceiling`] and a recorded working folder.
async fn confined(top: &Seed) -> SubAgent {
    let sub = SubAgent::child_task(top, None).await;
    sub.insert_workspace(&ceiling(), Some(&folder(&sub)), "ready")
        .await;
    sub
}

/// A running sub-agent of `top`'s task with [`ceiling`] whose working folder is not recorded yet.
async fn pending(top: &Seed) -> SubAgent {
    let sub = SubAgent::child_task(top, None).await;
    sub.insert_workspace(&ceiling(), None, "pending").await;
    sub
}

/// A running sub-agent of `top`'s task with [`ceiling`] and no folder of its own.
async fn ordinary(top: &Seed) -> SubAgent {
    SubAgent::spawned(top, None, &ceiling()).await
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

/// A `files@1:write` of `seed`'s task to `path`.
fn files_write(seed: &Seed, path: &str) -> ActionRequest {
    let args = json!({"content": "x", "path": path});
    tool_request(seed, "files@1:write", "internal:files", &args)
}

/// A `computer@1:exec` of `seed`'s task, in `cwd` when given.
fn exec(seed: &Seed, cwd: Option<&str>) -> ActionRequest {
    let args = cwd.map_or_else(
        || json!({"command": "ls"}),
        |cwd| json!({"command": "ls", "cwd": cwd}),
    );
    tool_request(seed, "computer@1:exec", "internal:computer", &args)
}

/// A `computer@1:start_program` of `seed`'s task.
fn start_program(seed: &Seed) -> ActionRequest {
    let args = json!({"command": "sleep 1", "name": "p"});
    tool_request(seed, "computer@1:start_program", "internal:computer", &args)
}

/// The tools a spawn here asks for: `files` `read`, inside the ceiling.
fn spawn_tools() -> String {
    tool_list(&[tool_entry("files", &["read"])])
}

/// Proposes `req` on the single path as its own agent.
async fn propose(h: &Harness, req: ActionRequest) -> ActionOutcome {
    let caller = req.agent_id.clone();
    propose_action(&h.deps, &caller, req).await.unwrap()
}

/// The outcome, stage and reason of `req`, proposed on the single path.
async fn verdict(h: &Harness, req: ActionRequest) -> (Outcome, String, String) {
    let out = propose(h, req).await;
    (out.outcome(), out.stage, out.reason)
}

/// The verdict of a BLOCK at stage `hard_rules` with `reason`.
fn blocked(reason: &str) -> (Outcome, String, String) {
    (Outcome::Block, HARD_RULES.into(), reason.into())
}

/// Asserts `got` is no refusal of the working-folder rule.
fn assert_not_this_rule(got: &(Outcome, String, String)) {
    assert!(!got.2.starts_with(RULE_PREFIX), "{got:?}");
}

#[tokio::test]
async fn a_confined_sub_agent_writes_only_inside_its_folder() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = confined(&top).await;
    let other = ordinary(&top).await;
    let got = verdict(&h, files_write(&sub.task, "~/proj/a.txt")).await;
    assert_eq!(got, blocked(OUTSIDE));
    let inside = format!("{}/a.txt", folder(&sub));
    let got = verdict(&h, files_write(&sub.task, &inside)).await;
    assert_not_this_rule(&got);
    assert_eq!(got, verdict(&h, files_write(&other.task, &inside)).await);
    cleanup(&top).await;
}

#[tokio::test]
async fn a_confined_sub_agent_execs_only_with_a_cwd_inside_its_folder() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = confined(&top).await;
    let other = ordinary(&top).await;
    let got = verdict(&h, exec(&sub.task, None)).await;
    assert_eq!(got, blocked(CWD_REQUIRED));
    let got = verdict(&h, exec(&sub.task, Some(REPO))).await;
    assert_eq!(got, blocked(CWD_REQUIRED));
    let cwd = folder(&sub);
    let got = verdict(&h, exec(&sub.task, Some(&cwd))).await;
    assert_not_this_rule(&got);
    assert_eq!(got, verdict(&h, exec(&other.task, Some(&cwd))).await);
    assert_eq!(h.dispatches(), 0);
    cleanup(&top).await;
}

#[tokio::test]
async fn a_confined_sub_agent_starts_no_program_even_inside_its_ceiling() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = confined(&top).await;
    let other = ordinary(&top).await;
    let got = verdict(&h, start_program(&sub.task)).await;
    assert_eq!(got, blocked(REFUSED));
    let got = verdict(&h, start_program(&other.task)).await;
    assert_not_this_rule(&got);
    cleanup(&top).await;
}

#[tokio::test]
async fn without_a_recorded_folder_every_write_and_exec_is_refused() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = pending(&top).await;
    let inside = format!("{}/a.txt", folder(&sub));
    let got = verdict(&h, files_write(&sub.task, &inside)).await;
    assert_eq!(got, blocked(OUTSIDE));
    let got = verdict(&h, exec(&sub.task, Some(&folder(&sub)))).await;
    assert_eq!(got, blocked(CWD_REQUIRED));
    cleanup(&top).await;
}

#[tokio::test]
async fn a_confined_sub_agent_spawns_only_a_sub_agent_with_its_own_folder() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = confined(&top).await;
    let other = ordinary(&top).await;
    let tools = spawn_tools();
    let got = verdict(&h, spawn_request(&sub.task, &tools)).await;
    assert_eq!(got, blocked(SPAWN_SHARED));
    let got = verdict(&h, spawn_request_with_repo(&sub.task, &tools, REPO)).await;
    assert_not_this_rule(&got);
    let same = spawn_request_with_repo(&other.task, &tools, REPO);
    assert_eq!(got, verdict(&h, same).await);
    cleanup(&top).await;
}

#[tokio::test]
async fn an_ordinary_sub_agent_and_a_lead_are_not_confined() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let other = ordinary(&top).await;
    for seed in [&other.task, &top] {
        for req in [
            files_write(seed, "~/proj/a.txt"),
            exec(seed, None),
            start_program(seed),
            spawn_request(seed, &spawn_tools()),
        ] {
            assert_not_this_rule(&verdict(&h, req).await);
        }
    }
    cleanup(&top).await;
}

#[tokio::test]
async fn a_confined_write_outside_is_refused_on_the_batch_path_too() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = confined(&top).await;
    let actions = vec![files_write(&sub.task, "~/proj/a.txt")];
    let out = propose_actions(&h.deps, &sub.task.agent, ActionBatch { actions })
        .await
        .unwrap();
    let [item] = out.results.as_slice() else {
        panic!("one result expected");
    };
    let Some(Item::Outcome(out)) = item.result.as_ref() else {
        panic!("an outcome expected");
    };
    let got = (out.outcome(), out.stage.clone(), out.reason.clone());
    assert_eq!(got, blocked(OUTSIDE));
    cleanup(&top).await;
}

#[tokio::test]
async fn a_spawn_repo_follows_the_one_repo_rule() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let tools = spawn_tools();
    for repo in ["/etc", "~/proj/", "~/a/../b"] {
        let got = verdict(&h, spawn_request_with_repo(&top, &tools, repo)).await;
        assert_eq!(got, blocked(SPAWN_ARGUMENTS), "{repo}");
    }
    let plain = verdict(&h, spawn_request(&top, &tools)).await;
    assert_ne!(plain.0, Outcome::Block, "{plain:?}");
    let got = verdict(&h, spawn_request_with_repo(&top, &tools, REPO)).await;
    assert_eq!(got, plain);
    cleanup(&top).await;
}
