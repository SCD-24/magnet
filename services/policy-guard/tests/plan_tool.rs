//! The worker-executed `plan` tool end to end (DB-gated on `DATABASE_URL`; the risk registry and
//! the judge are fakes): the guard decides and records, skips the judge, mints no token and
//! dispatches nothing; a show labels the task in enforce and a tainted plan write never asks; a
//! sub-agent, with a real `runtime.sub_agent` row, reaches only its own plan and task.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::gate::Fixture;
use common::sub_agent::{cleanup, tool_entry, tool_list, SubAgent};
use common::{connect, new_id, Harness, Seed};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::GateMode;
use policy_guard::store::Store;
use serde_json::{json, Value};

const PLAN_DESTINATION: &str = "internal:plan";
const HARD_RULES: &str = "hard_rules";
/// The plan task the seeded sub-agent was started for.
const OWN_TASK: &str = "T1";
/// Stage and reason of a plan read and of a plan write that skipped the judge.
const PLAN_READ: (&str, &str) = ("grant", "plan_read");
const PLAN_WRITE: (&str, &str) = ("grant", "plan_write");

/// A `TOOL_CALL` of `seed`'s task for the plan action `tool_ref` with `args` (keys in sorted order).
fn plan_request(seed: &Seed, tool_ref: &str, args: &Value) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = tool_ref.into();
    req.destination = PLAN_DESTINATION.into();
    req.arguments = serde_json::to_vec(args).unwrap();
    req.credential_handle = String::new();
    req
}

fn grant_plan(h: &Harness) {
    let grant = ("plan".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(grant);
}

/// A harness (both gates off) whose agents hold an allow grant for `plan`, and a lead's task.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    grant_plan(&h);
    Some((h, Seed::new(pool).await))
}

/// Proposes `req` with the registry reporting `show` as a read and every other action as a
/// reversible write, as the plan tool's definition does.
async fn propose(h: &Harness, req: ActionRequest) -> ActionOutcome {
    h.risk.read.store(req.tool_ref == "plan@1:show", SeqCst);
    let caller = req.agent_id.clone();
    propose_action(&h.deps, &caller, req).await.unwrap()
}

async fn call(h: &Harness, seed: &Seed, tool_ref: &str, args: &Value) -> ActionOutcome {
    propose(h, plan_request(seed, tool_ref, args)).await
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

/// The task's stored taint, read as the seeding role.
async fn stored_taint(seed: &Seed) -> Vec<String> {
    let mut tx = seed.tx().await;
    let (labels,): (Vec<String>,) =
        sqlx::query_as("SELECT inherited_taint FROM runtime.task WHERE id = $1::text")
            .bind(&seed.task)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    labels
}

#[tokio::test]
async fn a_leads_create_is_allowed_unjudged_untokened_and_not_dispatched() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let out = call(&h, &seed, "plan@1:create", &json!({"title": "t"})).await;
    assert_eq!(verdict(&out), allowed(PLAN_WRITE));
    assert_eq!(
        h.judge.calls.load(SeqCst),
        0,
        "a plan write skips the judge"
    );
    assert_ne!(out.decision_id, "");
    assert_eq!(out.execution_token, "");
    assert_eq!(out.result, Vec::<u8>::new());
    assert_eq!(h.dispatches(), 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn a_tainted_leads_update_stays_allowed_and_record_review_is_refused() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let mut tainted = plan_request(&seed, "plan@1:update", &json!({"plan": new_id()}));
    tainted.taint = vec!["web".into()];
    let out = propose(&h, tainted).await;
    assert_eq!(verdict(&out), allowed(PLAN_WRITE));
    let out = call(&h, &seed, "plan@1:record_review", &json!({})).await;
    assert_eq!(verdict(&out), blocked("plan_reviewer_only"));
    assert_eq!(h.dispatches(), 0);
    seed.cleanup().await;
}

#[tokio::test]
async fn in_enforce_a_show_labels_the_task_and_a_note_does_not() {
    let Some(f) = Fixture::new(GateMode::Enforce).await else {
        return;
    };
    grant_plan(&f.h);
    let plan = json!({"plan": new_id()});
    let out = call(&f.h, &f.seed, "plan@1:note", &plan).await;
    assert_eq!(verdict(&out), allowed(PLAN_WRITE));
    assert_eq!(stored_taint(&f.seed).await, Vec::<String>::new());
    let out = call(&f.h, &f.seed, "plan@1:show", &plan).await;
    assert_eq!(verdict(&out), allowed(PLAN_READ));
    assert_eq!(stored_taint(&f.seed).await, ["web"]);
    // The task is tainted now: a plan write still never asks.
    let out = call(&f.h, &f.seed, "plan@1:update", &plan).await;
    assert_eq!(verdict(&out), allowed(PLAN_WRITE));
    assert_eq!(f.judge_calls(), 0);
    assert_eq!(f.h.dispatches(), 0);
    f.seed.cleanup().await;
}

#[tokio::test]
async fn a_sub_agent_reaches_only_its_own_plan_and_task() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let ceiling = tool_list(&[tool_entry("plan", &["show", "task", "map", "note"])]);
    let (plan, other) = (new_id(), new_id());
    let sub = SubAgent::child_task(&top, None).await;
    sub.insert_linked(&ceiling, Some(&plan), Some(OWN_TASK), None)
        .await;
    let cases = [
        ("plan@1:show", json!({"plan": plan}), allowed(PLAN_READ)),
        (
            "plan@1:show",
            json!({"plan": other}),
            blocked("plan_not_yours"),
        ),
        (
            "plan@1:task",
            json!({"ids": [OWN_TASK], "plan": plan}),
            allowed(PLAN_WRITE),
        ),
        (
            "plan@1:task",
            json!({"ids": ["T2"], "plan": plan}),
            blocked("plan_task_not_yours"),
        ),
        (
            "plan@1:map",
            json!({"op": "write", "plan": plan}),
            blocked("plan_map_read_only"),
        ),
        (
            "plan@1:create",
            json!({"plan": plan}),
            blocked("plan_lead_only"),
        ),
    ];
    for (tool_ref, args, want) in cases {
        let out = call(&h, &sub.task, tool_ref, &args).await;
        assert_eq!(verdict(&out), want, "{tool_ref} {args}");
    }
    assert_eq!(h.dispatches(), 0);
    cleanup(&top).await;
}

#[tokio::test]
async fn a_sub_agent_without_a_plan_link_is_refused() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let ceiling = tool_list(&[tool_entry("plan", &["show", "task", "map", "note"])]);
    let sub = SubAgent::spawned(&top, None, &ceiling).await;
    let out = call(&h, &sub.task, "plan@1:show", &json!({"plan": new_id()})).await;
    assert_eq!(verdict(&out), blocked("plan_not_linked"));
    cleanup(&top).await;
}

#[tokio::test]
async fn a_show_on_another_tools_destination_is_destination_invalid() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let mut req = plan_request(&seed, "plan@1:show", &json!({"plan": new_id()}));
    req.destination = "internal:skills".into();
    let out = propose(&h, req).await;
    assert_eq!(verdict(&out), blocked("destination_invalid"));
    seed.cleanup().await;
}
