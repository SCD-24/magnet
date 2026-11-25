//! Approved retries against a judge that answers ASK or BLOCK (DB-gated on `DATABASE_URL`).
//! Judge-down and new-deny-rule retries live in `approvals.rs`.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use async_trait::async_trait;
use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{GrantMode, JudgeRequest, JudgeVerdict, Outcome};
use policy_guard::api::propose_action;
use policy_guard::clients::{ClientError, IntentJudge};
use policy_guard::store::Store;

struct FixedJudge(JudgeVerdict);

#[async_trait]
impl IntentJudge for FixedJudge {
    async fn judge(&self, _req: JudgeRequest) -> Result<(JudgeVerdict, String), ClientError> {
        Ok((self.0, String::new()))
    }
}

/// Asks via the grant, approves, then retries against a judge answering `verdict`.
async fn approved_retry(verdict: JudgeVerdict) -> Option<(Seed, Harness, String, Outcome)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let mut h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    let req = seed.request();
    let first = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(first.outcome(), Outcome::Ask);
    seed.set_approval_status(&req.request_id, "approved").await;
    h.deps.judge = Arc::new(FixedJudge(verdict));
    let again = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    Some((seed, h, first.approval_id, again.outcome()))
}

async fn approval_status(seed: &Seed, approval_id: &str) -> String {
    let mut tx = seed.tx().await;
    let (status,): (String,) =
        sqlx::query_as("SELECT status FROM policy.approval WHERE id = $1::text")
            .bind(approval_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    status
}

#[tokio::test]
async fn approved_retry_with_judge_ask_is_allowed_dispatched_once_and_consumed() {
    let Some((seed, h, approval_id, outcome)) = approved_retry(JudgeVerdict::Ask).await else {
        return;
    };
    assert_eq!(outcome, Outcome::Allow);
    assert_eq!(h.dispatches(), 1);
    assert_eq!(approval_status(&seed, &approval_id).await, "consumed");
    seed.cleanup().await;
}

#[tokio::test]
async fn approved_retry_with_judge_block_still_blocks() {
    let Some((seed, h, approval_id, outcome)) = approved_retry(JudgeVerdict::Block).await else {
        return;
    };
    assert_eq!(outcome, Outcome::Block);
    assert_eq!(h.dispatches(), 0);
    assert_ne!(approval_status(&seed, &approval_id).await, "consumed");
    seed.cleanup().await;
}
