//! A sub-agent's proposals end to end (DB-gated on `DATABASE_URL`), with a real `runtime.sub_agent`
//! row behind the task: its tool calls stay inside the frozen ceiling and off the never-grantable
//! list, it never messages or delegates, and it spawns only below the depth limit and within its
//! own ceiling, and never past the total its root task may ever create. The same child task without
//! the row is an ordinary task.
#![allow(clippy::result_large_err)]
mod common;

use common::room::delegation;
use common::sub_agent::{cleanup, spawn_request, tool_entry, tool_list, SubAgent};
use common::{connect, DbPrincipals, Harness, Seed};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::store::Store;
use std::sync::Arc;

const HARD_RULES: &str = "hard_rules";
const ACTION_NOT_GRANTED: &str = "action_not_granted";
const NOT_GRANTED: &str = "sub_agent_tool_not_granted";
const NEVER_GRANTABLE: &str = "sub_agent_never_grantable";
const ACTION_NOT_ALLOWED: &str = "sub_agent_action_not_allowed";
const DEPTH_EXCEEDED: &str = "sub_agent_depth_exceeded";
const TOTAL_REACHED: &str = "sub_agent_total_reached";
/// The total the total-cap test runs under (`SUB_AGENT_MAX_TOTAL`).
const SMALL_TOTAL: i32 = 3;
/// Stage and reason of the staged evaluation's ALLOW for a call under an allow grant.
const STAGED_ALLOW: (&str, &str) = ("grant", "grant_allow");
/// Stage and reason of a spawn no hard rule, user rule or taint stops.
const SPAWN_ALLOW: (&str, &str) = ("grant", "spawn_allow");

/// The tool and action of the ceiling.
const CEILING_TOOL: &str = "mail";
const CEILING_ACTION: &str = "send";
const IN_CEILING: &str = "mail@1:send";
/// Another action of the ceiling's tool.
const OTHER_ACTION: &str = "read";
const OTHER_ACTION_REF: &str = "mail@1:read";
/// A tool the agent holds a grant for and the ceiling does not list.
const OTHER_TOOL: &str = "calendar";
const OTHER_TOOL_REF: &str = "calendar@1:send";
/// Never-grantable entries, as `(tool id, action, tool ref)`.
const NEVER: [(&str, &str, &str); 2] = [
    ("computer", "exec_root", "computer@1:exec_root"),
    ("rooms", "post", "rooms@1:post"),
];

/// A harness whose agents hold allow grants for `mail` and every tool of `extra`, and a user's
/// (top-level) task.
async fn setup(extra: &[&str]) -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    let grants = extra.iter().map(|t| ((*t).to_string(), GrantMode::Allow));
    h.principals.extra_grants.lock().unwrap().extend(grants);
    Some((h, Seed::new(pool).await))
}

/// The ceiling `[{mail, [send]}]`.
fn mail_send() -> String {
    tool_list(&[tool_entry(CEILING_TOOL, &[CEILING_ACTION])])
}

async fn propose(h: &Harness, req: ActionRequest) -> ActionOutcome {
    let caller = req.agent_id.clone();
    propose_action(&h.deps, &caller, req).await.unwrap()
}

/// A `TOOL_CALL` of `seed`'s task for `tool_ref`.
async fn call(h: &Harness, seed: &Seed, tool_ref: &str) -> ActionOutcome {
    let mut req = seed.request();
    req.tool_ref = tool_ref.into();
    propose(h, req).await
}

/// A `SPAWN_SUBAGENT` of `seed`'s task asking for `tool`'s `action`.
async fn spawn(h: &Harness, seed: &Seed, tool: &str, action: &str) -> ActionOutcome {
    let tools = tool_list(&[tool_entry(tool, &[action])]);
    propose(h, spawn_request(seed, &tools)).await
}

fn verdict(out: &ActionOutcome) -> (Outcome, &str, &str) {
    (out.outcome(), out.stage.as_str(), out.reason.as_str())
}

fn allowed((stage, reason): (&'static str, &'static str)) -> (Outcome, &'static str, &'static str) {
    (Outcome::Allow, stage, reason)
}

fn blocked(reason: &str) -> (Outcome, &str, &str) {
    (Outcome::Block, HARD_RULES, reason)
}

#[tokio::test]
async fn a_call_inside_the_ceiling_gets_the_staged_decision() {
    let Some((h, top)) = setup(&[]).await else {
        return;
    };
    let sub = SubAgent::child_task(&top, None).await;
    let ordinary = call(&h, &sub.task, IN_CEILING).await;
    assert_eq!(verdict(&ordinary), allowed(STAGED_ALLOW));
    sub.insert(&mail_send()).await;
    let out = call(&h, &sub.task, IN_CEILING).await;
    assert_eq!(verdict(&out), allowed(STAGED_ALLOW));
    cleanup(&top).await;
}

#[tokio::test]
async fn a_call_outside_the_ceiling_is_blocked_only_once_the_task_is_a_sub_agents() {
    let Some((h, top)) = setup(&[OTHER_TOOL]).await else {
        return;
    };
    let sub = SubAgent::child_task(&top, None).await;
    for tool_ref in [OTHER_ACTION_REF, OTHER_TOOL_REF] {
        let ordinary = call(&h, &sub.task, tool_ref).await;
        assert_eq!(verdict(&ordinary), allowed(STAGED_ALLOW), "{tool_ref}");
    }
    sub.insert(&mail_send()).await;
    for tool_ref in [OTHER_ACTION_REF, OTHER_TOOL_REF] {
        let out = call(&h, &sub.task, tool_ref).await;
        assert_eq!(verdict(&out), blocked(NOT_GRANTED), "{tool_ref}");
    }
    cleanup(&top).await;
}

#[tokio::test]
async fn a_never_grantable_call_is_blocked_even_when_the_ceiling_lists_it() {
    let tools = NEVER.map(|(tool, _, _)| tool);
    let Some((h, top)) = setup(&tools).await else {
        return;
    };
    let entries = NEVER.map(|(tool, action, _)| tool_entry(tool, &[action]));
    let sub = SubAgent::spawned(&top, None, &tool_list(&entries)).await;
    for (_, _, tool_ref) in NEVER {
        let out = call(&h, &sub.task, tool_ref).await;
        assert_eq!(verdict(&out), blocked(NEVER_GRANTABLE), "{tool_ref}");
    }
    cleanup(&top).await;
}

#[tokio::test]
async fn a_sub_agent_never_messages_or_delegates() {
    let Some((h, top)) = setup(&[]).await else {
        return;
    };
    let other = top.sibling().await;
    let sub = SubAgent::child_task(&top, None).await;
    let hand_offs = |seed: &Seed| {
        [
            seed.message_request(&other.agent),
            delegation(seed, &other.agent, false),
        ]
    };
    for req in hand_offs(&sub.task) {
        let ordinary = propose(&h, req).await;
        assert_ne!(ordinary.reason, ACTION_NOT_ALLOWED);
    }
    sub.insert(&mail_send()).await;
    for req in hand_offs(&sub.task) {
        let out = propose(&h, req).await;
        assert_eq!(verdict(&out), blocked(ACTION_NOT_ALLOWED));
    }
    cleanup(&top).await;
}

#[tokio::test]
async fn a_sub_agent_spawns_below_the_depth_limit_and_not_at_it() {
    let Some((h, top)) = setup(&[]).await else {
        return;
    };
    let ceiling = mail_send();
    let mut deepest = SubAgent::spawned(&top, None, &ceiling).await;
    let out = spawn(&h, &deepest.task, CEILING_TOOL, CEILING_ACTION).await;
    assert_eq!(verdict(&out), allowed(SPAWN_ALLOW));
    while deepest.depth < h.deps.sub_agent_max_depth {
        deepest = SubAgent::spawned(&deepest.task, Some(&deepest), &ceiling).await;
    }
    let out = spawn(&h, &deepest.task, CEILING_TOOL, CEILING_ACTION).await;
    assert_eq!(verdict(&out), blocked(DEPTH_EXCEEDED));
    cleanup(&top).await;
}

#[tokio::test]
async fn a_sub_agent_grants_its_child_nothing_outside_its_own_ceiling() {
    let Some((h, top)) = setup(&[OTHER_TOOL]).await else {
        return;
    };
    let sub = SubAgent::child_task(&top, None).await;
    let outside = [(CEILING_TOOL, OTHER_ACTION), (OTHER_TOOL, CEILING_ACTION)];
    for (tool, action) in outside {
        let ordinary = spawn(&h, &sub.task, tool, action).await;
        assert_eq!(verdict(&ordinary), allowed(SPAWN_ALLOW));
    }
    sub.insert(&mail_send()).await;
    for (tool, action) in outside {
        let out = spawn(&h, &sub.task, tool, action).await;
        assert_eq!(verdict(&out), blocked(NOT_GRANTED), "{tool}:{action}");
    }
    cleanup(&top).await;
}

#[tokio::test]
async fn a_root_at_its_total_spawns_no_more_even_when_every_sub_agent_has_ended() {
    let Some((mut h, top)) = setup(&[]).await else {
        return;
    };
    h.deps.sub_agent_max_total = SMALL_TOTAL;
    let ceiling = mail_send();
    let other_root = top.sibling().await;
    SubAgent::spawned(&other_root, None, &ceiling).await;
    let first = SubAgent::spawned(&top, None, &ceiling).await;
    let nested = SubAgent::spawned(&first.task, Some(&first), &ceiling).await;
    nested.end("completed").await;
    first.end("failed").await;
    // Two ended rows under the root (one of them nested): one short of the total.
    let out = spawn(&h, &top, CEILING_TOOL, CEILING_ACTION).await;
    assert_eq!(verdict(&out), allowed(SPAWN_ALLOW));
    let third = SubAgent::spawned(&top, None, &ceiling).await;
    third.end("cancelled").await;
    // Nothing is running, and the root and its sub-agent are both refused: the total is the tree's.
    for seed in [&top, &first.task] {
        let out = spawn(&h, seed, CEILING_TOOL, CEILING_ACTION).await;
        assert_eq!(verdict(&out), blocked(TOTAL_REACHED));
    }
    // Another root task of the same user has its own total.
    let out = spawn(&h, &other_root, CEILING_TOOL, CEILING_ACTION).await;
    assert_eq!(verdict(&out), allowed(SPAWN_ALLOW));
    cleanup(&top).await;
}

/// A harness whose grants are the real `policy."grant"` rows (so the parent's grant can list
/// fewer actions than the ceiling), and a user's task whose agent holds a `mail` grant listing
/// `actions` (NULL = legacy).
async fn setup_grant(actions: Option<&[&str]>) -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let top = Seed::new(pool.clone()).await;
    top.add_grant("mail").await;
    top.set_grant_actions("mail", actions).await;
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    h.deps.principals = Arc::new(DbPrincipals { pool });
    Some((h, top))
}

async fn cleanup_all(top: &Seed) {
    cleanup(top).await;
    top.cleanup_grants().await;
}

/// #804: the ceiling lists `mail:read` but the parent's grant lists only `send`. The ceiling check
/// and the "grant is held" check both pass, so only the grant gate that follows refuses it.
#[tokio::test]
async fn a_call_the_ceiling_lists_but_the_parents_grant_does_not_is_blocked_by_the_grant_gate() {
    let Some((h, top)) = setup_grant(Some(&[CEILING_ACTION])).await else {
        return;
    };
    let ceiling = tool_list(&[tool_entry(CEILING_TOOL, &[CEILING_ACTION, OTHER_ACTION])]);
    let sub = SubAgent::spawned(&top, None, &ceiling).await;
    let out = call(&h, &sub.task, IN_CEILING).await;
    assert_eq!(verdict(&out), allowed(STAGED_ALLOW));
    let out = call(&h, &sub.task, OTHER_ACTION_REF).await;
    assert_eq!(verdict(&out), blocked(ACTION_NOT_GRANTED));
    cleanup_all(&top).await;
}

/// #804: the parent's grant is read on every call ("the parent's current grants"): narrowing it
/// after the spawn, with the frozen ceiling unchanged, refuses the next call.
#[tokio::test]
async fn narrowing_the_parents_grant_after_the_spawn_refuses_the_next_call() {
    let Some((h, top)) = setup_grant(Some(&[CEILING_ACTION, OTHER_ACTION])).await else {
        return;
    };
    let ceiling = tool_list(&[tool_entry(CEILING_TOOL, &[CEILING_ACTION, OTHER_ACTION])]);
    let sub = SubAgent::spawned(&top, None, &ceiling).await;
    let out = call(&h, &sub.task, OTHER_ACTION_REF).await;
    assert_eq!(verdict(&out), allowed(STAGED_ALLOW));
    top.set_grant_actions(CEILING_TOOL, Some(&[CEILING_ACTION]))
        .await;
    let out = call(&h, &sub.task, OTHER_ACTION_REF).await;
    assert_eq!(verdict(&out), blocked(ACTION_NOT_GRANTED));
    let out = call(&h, &sub.task, IN_CEILING).await;
    assert_eq!(verdict(&out), allowed(STAGED_ALLOW));
    cleanup_all(&top).await;
}

/// #804 / #830: a legacy parent grant without an action list covers nothing, even for an action
/// the ceiling lists.
#[tokio::test]
async fn a_legacy_null_parent_grant_refuses_a_call_the_ceiling_lists() {
    let Some((h, top)) = setup_grant(None).await else {
        return;
    };
    let sub = SubAgent::spawned(&top, None, &mail_send()).await;
    let out = call(&h, &sub.task, IN_CEILING).await;
    assert_eq!(verdict(&out), blocked(ACTION_NOT_GRANTED));
    cleanup_all(&top).await;
}
