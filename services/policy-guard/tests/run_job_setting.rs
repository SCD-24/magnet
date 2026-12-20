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

const OVER: &str = "run_job_minutes_over_setting";
const COMPUTER: &str = "internal:computer";

type Verdict = (Outcome, String, String);

fn harness(pool: PgPool) -> Harness {
    let h = Harness::new(Store::from_pool(pool));
    let grant = ("computer".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(grant);
    h.risk.computer_internal.store(true, SeqCst);
    h
}

async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    Some((harness(pool.clone()), Seed::new(pool).await))
}

fn computer(seed: &Seed, action: &str, args: &serde_json::Value) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = format!("computer@1:{action}");
    req.destination = COMPUTER.into();
    req.arguments = serde_json::to_vec(args).unwrap();
    req.credential_handle = String::new();
    req
}

fn run_job(seed: &Seed, minutes: Option<i64>) -> ActionRequest {
    let mut args = json!({"name": "build", "command": "cargo test"});
    if let Some(m) = minutes {
        args["minutes"] = json!(m);
    }
    computer(seed, "run_job", &args)
}

fn exec(seed: &Seed) -> ActionRequest {
    computer(seed, "exec", &json!({"command": "ls", "minutes": 500}))
}

async fn propose(h: &Harness, req: ActionRequest) -> Result<Verdict, Status> {
    let caller = req.agent_id.clone();
    let out = propose_action(&h.deps, &caller, req).await?;
    Ok((out.outcome(), out.stage, out.reason))
}

async fn verdict(h: &Harness, req: ActionRequest) -> Verdict {
    propose(h, req).await.unwrap()
}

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
    let empty = locked.deps.store.dev_job_minutes_max("", &seed.agent).await;
    assert!(empty.is_err(), "{empty:?}");
    seed.cleanup_dev_settings().await;
}
