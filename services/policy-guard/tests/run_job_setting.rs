//! The user's `job_minutes_max` setting end to end (DB-gated on `DATABASE_URL`): a `run_job`
//! whose minutes exceed it is blocked at `hard_rules`, on the single and the batch path, for a
//! lead and a sub-agent; any other action is never read against it, and a failed read of the cap
//! fails the proposal.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::sub_agent::{cleanup, tool_entry, tool_list, SubAgent};
use common::{connect, Harness, Seed};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionRequest, GrantMode, Outcome};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::store::Store;
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tonic::{Code, Status};

/// The refusal under test.
const OVER: &str = "run_job_minutes_over_setting";
/// The computer tool's only internal destination.
const COMPUTER: &str = "internal:computer";

/// An outcome, stage and reason.
type Verdict = (Outcome, String, String);

/// A harness on `pool` whose agents hold an allow grant of `computer` on its internal destination.
fn harness(pool: PgPool) -> Harness {
    let h = Harness::new(Store::from_pool(pool));
    let grant = ("computer".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(grant);
    h.risk.computer_internal.store(true, SeqCst);
    h
}

/// [`harness`] on the database and a user's (top-level) task.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    Some((harness(pool.clone()), Seed::new(pool).await))
}

/// A `computer@1:` `action` of `seed`'s task with `args`.
fn computer(seed: &Seed, action: &str, args: &serde_json::Value) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = format!("computer@1:{action}");
    req.destination = COMPUTER.into();
    req.arguments = serde_json::to_vec(args).unwrap();
    req.credential_handle = String::new();
    req
}

/// A `run_job` of `seed`'s task for `minutes`, the argument absent when `None`.
fn run_job(seed: &Seed, minutes: Option<i64>) -> ActionRequest {
    let mut args = json!({"name": "build", "command": "cargo test"});
    if let Some(m) = minutes {
        args["minutes"] = json!(m);
    }
    computer(seed, "run_job", &args)
}

/// A `computer@1:exec` of `seed`'s task that names far more minutes than any cap.
fn exec(seed: &Seed) -> ActionRequest {
    computer(seed, "exec", &json!({"command": "ls", "minutes": 500}))
}

/// The result of `req` on the single path, as its own agent.
async fn propose(h: &Harness, req: ActionRequest) -> Result<Verdict, Status> {
    let caller = req.agent_id.clone();
    let out = propose_action(&h.deps, &caller, req).await?;
    Ok((out.outcome(), out.stage, out.reason))
}

/// The verdict of `req` on the single path.
async fn verdict(h: &Harness, req: ActionRequest) -> Verdict {
    propose(h, req).await.unwrap()
}

/// The verdict of this rule's BLOCK.
fn blocked() -> Verdict {
    (Outcome::Block, "hard_rules".into(), OVER.into())
}

#[tokio::test]
async fn without_a_setting_a_120_minute_job_is_decided_as_before() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let long = verdict(&h, run_job(&seed, Some(120))).await;
    assert_ne!(long.2, OVER, "{long:?}");
    assert_ne!(long.0, Outcome::Block, "{long:?}");
    assert_eq!(long, verdict(&h, run_job(&seed, Some(30))).await);
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn a_user_cap_blocks_longer_and_absent_minutes_and_passes_the_cap_itself() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let before = verdict(&h, run_job(&seed, Some(20))).await;
    seed.set_job_minutes_max(None, 20).await;
    assert_eq!(verdict(&h, run_job(&seed, Some(21))).await, blocked());
    assert_eq!(verdict(&h, run_job(&seed, None)).await, blocked());
    assert_eq!(verdict(&h, run_job(&seed, Some(20))).await, before);
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn an_agent_override_wins_over_the_user_cap_for_that_agent_only() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let other = seed.sibling().await;
    let before = verdict(&h, run_job(&seed, Some(50))).await;
    seed.set_job_minutes_max(None, 20).await;
    seed.set_job_minutes_max(Some(&seed.agent), 60).await;
    assert_eq!(verdict(&h, run_job(&seed, Some(50))).await, before);
    assert_eq!(verdict(&h, run_job(&seed, Some(61))).await, blocked());
    assert_eq!(verdict(&h, run_job(&other, Some(50))).await, blocked());
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn another_computer_action_is_never_read_against_the_cap() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let before = verdict(&h, exec(&seed)).await;
    seed.set_job_minutes_max(None, 1).await;
    let after = verdict(&h, exec(&seed)).await;
    assert_ne!(after.2, OVER, "{after:?}");
    assert_eq!(after, before);
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn a_sub_agent_job_is_capped_by_its_parent_agent_value() {
    let Some((h, top)) = setup().await else {
        return;
    };
    let sub = SubAgent::child_task(&top, None).await;
    sub.insert(&tool_list(&[tool_entry("computer", &["run_job"])]))
        .await;
    top.set_job_minutes_max(Some(&top.agent), 20).await;
    assert_eq!(verdict(&h, run_job(&sub.task, Some(21))).await, blocked());
    let fits = verdict(&h, run_job(&sub.task, Some(20))).await;
    assert_ne!(fits.2, OVER, "{fits:?}");
    cleanup(&top).await;
    top.cleanup_dev_settings().await;
}

#[tokio::test]
async fn a_batched_job_over_the_cap_is_blocked_and_the_other_item_decided_as_before() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let before = verdict(&h, exec(&seed)).await;
    seed.set_job_minutes_max(None, 20).await;
    let actions = vec![run_job(&seed, Some(21)), exec(&seed)];
    let out = propose_actions(&h.deps, &seed.agent, ActionBatch { actions })
        .await
        .unwrap();
    let got: Vec<Verdict> = out
        .results
        .iter()
        .map(|r| match r.result.as_ref().unwrap() {
            Item::Outcome(o) => (o.outcome(), o.stage.clone(), o.reason.clone()),
            Item::Error(e) => panic!("unexpected item error {}", e.message),
        })
        .collect();
    assert_eq!(got, [blocked(), before]);
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn a_failed_cap_read_fails_the_job_and_never_allows_it() {
    let Some((_, seed)) = setup().await else {
        return;
    };
    // Only the cap read touches runtime.dev_setting: while it is locked, that read times out on a
    // pool with a short lock timeout, and another action is still decided.
    let opts = (*seed.pool.connect_options()).clone();
    let opts = opts.options([("lock_timeout", "100")]);
    let locked = harness(PgPoolOptions::new().connect_with(opts).await.unwrap());
    let mut tx = seed.tx().await;
    sqlx::query("LOCK TABLE runtime.dev_setting IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let job = propose(&locked, run_job(&seed, Some(1))).await;
    let other = propose(&locked, exec(&seed)).await;
    tx.rollback().await.unwrap();
    let err = job.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "store_unavailable")
    );
    assert_ne!(other.unwrap().2, OVER);
    // No user: the function answers NULL, an error and never "no cap".
    let empty = locked.deps.store.dev_job_minutes_max("", &seed.agent).await;
    assert!(empty.is_err(), "{empty:?}");
    seed.cleanup_dev_settings().await;
}
