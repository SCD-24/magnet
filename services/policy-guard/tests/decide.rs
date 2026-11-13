//! `DecideApproval` / `ConvertApprovalToRule` integration tests (DB-gated, fake clients).
// Handlers return `Result<_, tonic::Status>`; that shape is fixed by tonic.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, ConvertApprovalToRuleRequest, ConvertApprovalToRuleResponse,
    DecideApprovalRequest, DecideApprovalResponse, GrantMode, Outcome,
};
use policy_guard::api::{convert_approval_to_rule, decide_approval, propose_action};
use policy_guard::store::Store;
use tonic::{Code, Status};

const USER_TOKEN: &str = "sub-user";
const STEP_UP_TOKEN: &str = "sub-user:stepup";

struct Ctx {
    seed: Seed,
    h: Harness,
}

async fn setup(mode: GrantMode) -> Option<Ctx> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = mode;
    h.users.link("sub-user", &seed.user);
    Some(Ctx { seed, h })
}

impl Ctx {
    async fn propose(&self, req: &ActionRequest) -> ActionOutcome {
        propose_action(&self.h.deps, &self.seed.agent, req.clone())
            .await
            .unwrap()
    }

    /// Proposes a fresh request and returns it with its approval id.
    async fn ask(&self) -> (ActionRequest, String, String) {
        let req = self.seed.request();
        let out = self.propose(&req).await;
        assert_eq!(out.outcome(), Outcome::Ask);
        let mut tx = self.seed.tx().await;
        let (hash,): (String,) =
            sqlx::query_as("SELECT encode(action_hash, 'hex') FROM policy.approval WHERE id = $1")
                .bind(&out.approval_id)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        tx.rollback().await.unwrap();
        (req, out.approval_id, hash)
    }

    async fn decide(
        &self,
        (id, hash): (&str, &str),
        approve: bool,
        token: &str,
    ) -> Result<DecideApprovalResponse, Status> {
        decide_approval(
            &self.h.deps,
            DecideApprovalRequest {
                approval_id: id.into(),
                approve,
                action_hash: hash.into(),
                user_oidc_token: token.into(),
                ..Default::default()
            },
        )
        .await
    }

    async fn convert(
        &self,
        id: &str,
        token: &str,
    ) -> Result<ConvertApprovalToRuleResponse, Status> {
        convert_approval_to_rule(
            &self.h.deps,
            ConvertApprovalToRuleRequest {
                approval_id: id.into(),
                user_oidc_token: token.into(),
            },
        )
        .await
    }

    async fn scalar(&self, sql: &'static str, bind: &str) -> String {
        let mut tx = self.seed.tx().await;
        let (v,): (String,) = sqlx::query_as(sql)
            .bind(bind)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        v
    }

    /// True when the guard has recorded a delivered signal for the approval.
    async fn signalled(&self, id: &str) -> bool {
        let sql =
            "SELECT (signalled_at IS NOT NULL)::text FROM policy.approval WHERE id = $1::text";
        self.scalar(sql, id).await == "true"
    }

    fn signals(&self) -> Vec<(String, String, bool)> {
        self.h.signals.sent.lock().unwrap().clone()
    }
}

fn fail_reason(err: &Status) -> &str {
    assert_eq!(err.code(), Code::FailedPrecondition);
    err.message()
}

#[tokio::test]
async fn approve_then_repropose_allows_and_consumes() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (req, id, hash) = c.ask().await;
    let res = c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    assert!(res.approved);
    assert_eq!(c.signals(), vec![(c.seed.task.clone(), id.clone(), true)]);
    assert!(c.signalled(&id).await);
    let ev = "SELECT count(*)::text FROM event_log.event WHERE type = 'approval.decided' \
              AND task_id = $1::text";
    assert_eq!(c.scalar(ev, &c.seed.task).await, "1");
    assert_eq!(c.propose(&req).await.outcome(), Outcome::Allow);
    assert_eq!(c.h.dispatches(), 1);
    let st = "SELECT status FROM policy.approval WHERE id = $1::text";
    assert_eq!(c.scalar(st, &id).await, "consumed");
    c.seed.cleanup().await;
}

#[tokio::test]
async fn deny_then_repropose_denies() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (req, id, hash) = c.ask().await;
    c.decide((&id, &hash), false, USER_TOKEN).await.unwrap();
    assert_eq!(c.signals(), vec![(c.seed.task.clone(), id, false)]);
    assert_eq!(c.propose(&req).await.outcome(), Outcome::Deny);
    assert_eq!(c.h.dispatches(), 0);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn expired_approval_cannot_be_decided() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (req, id, hash) = c.ask().await;
    c.seed.expire_approval(&req.request_id).await;
    let err = c.decide((&id, &hash), true, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "approval_expired");
    let st = "SELECT status FROM policy.approval WHERE id = $1::text";
    assert_eq!(c.scalar(st, &id).await, "expired");
    assert_eq!(c.signals().len(), 0);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn hash_mismatch_is_rejected() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (_, id, _) = c.ask().await;
    let wrong = "00".repeat(32);
    let err = c.decide((&id, &wrong), true, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "action_hash_mismatch");
    assert_eq!(c.signals().len(), 0);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn identity_failures_map_to_status_codes() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (_, id, hash) = c.ask().await;
    c.h.users.link("sub-other", &"0".repeat(26));
    let other = c.decide((&id, &hash), true, "sub-other").await.unwrap_err();
    assert_eq!(other.code(), Code::NotFound);
    let stranger = c.decide((&id, &hash), true, "nobody").await.unwrap_err();
    assert_eq!(stranger.code(), Code::PermissionDenied);
    let bad = c.decide((&id, &hash), true, "bad").await.unwrap_err();
    assert_eq!(bad.code(), Code::Unauthenticated);
    assert_eq!(c.signals().len(), 0);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn write_irreversible_needs_step_up() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    c.h.risk.irreversible.store(true, Ordering::SeqCst);
    let (_, id, hash) = c.ask().await;
    let err = c.decide((&id, &hash), true, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "step_up_required");
    assert_eq!(c.signals().len(), 0);
    c.decide((&id, &hash), true, STEP_UP_TOKEN).await.unwrap();
    assert_eq!(c.signals().len(), 1);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn repeat_is_idempotent_and_conflict_is_rejected() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (_, id, hash) = c.ask().await;
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    let err = c.decide((&id, &hash), false, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "already_decided");
    let ev = "SELECT count(*)::text FROM event_log.event WHERE type = 'approval.decided' \
              AND task_id = $1::text";
    assert_eq!(c.scalar(ev, &c.seed.task).await, "1");
    c.seed.cleanup().await;
}

#[tokio::test]
async fn signal_failure_after_commit_is_not_an_error() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (_, id, hash) = c.ask().await;
    c.h.signals.fail.store(true, Ordering::SeqCst);
    assert!(
        c.decide((&id, &hash), true, USER_TOKEN)
            .await
            .unwrap()
            .approved
    );
    assert_eq!(c.signals().len(), 0);
    assert!(!c.signalled(&id).await);
    c.h.signals.fail.store(false, Ordering::SeqCst);
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    assert_eq!(c.signals().len(), 1);
    assert!(c.signalled(&id).await);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn consumed_approval_cannot_be_decided_again() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (req, id, hash) = c.ask().await;
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    assert_eq!(c.propose(&req).await.outcome(), Outcome::Allow);
    let err = c.decide((&id, &hash), true, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "already_decided");
    assert_eq!(c.signals().len(), 1);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn empty_hash_is_rejected_before_token_verification() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (_, id, _) = c.ask().await;
    let err = c.decide((&id, ""), true, "bad").await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn repeat_decision_after_expiry_fails() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (req, id, hash) = c.ask().await;
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    c.seed.expire_approval(&req.request_id).await;
    let err = c.decide((&id, &hash), true, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "approval_expired");
    assert_eq!(c.signals().len(), 1);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn expiry_is_checked_before_the_hash() {
    let Some(c) = setup(GrantMode::Approve).await else {
        return;
    };
    let (req, id, _) = c.ask().await;
    c.seed.expire_approval(&req.request_id).await;
    let wrong = "00".repeat(32);
    let err = c.decide((&id, &wrong), true, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "approval_expired");
    let st = "SELECT status FROM policy.approval WHERE id = $1::text";
    assert_eq!(c.scalar(st, &id).await, "expired");
    c.seed.cleanup().await;
}

#[tokio::test]
async fn converted_rule_does_not_allow_another_agent() {
    let Some(c) = setup(GrantMode::Allow).await else {
        return;
    };
    c.seed.add_rule("ask", false).await;
    let (_, id, hash) = c.ask().await;
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    c.convert(&id, USER_TOKEN).await.unwrap();
    let other = c.seed.sibling().await;
    let out = propose_action(&c.h.deps, &other.agent, other.request())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn conversion_creates_rule_that_allows_the_same_action() {
    let Some(c) = setup(GrantMode::Allow).await else {
        return;
    };
    c.seed.add_rule("ask", false).await;
    let (_, id, hash) = c.ask().await;
    let pending = c.convert(&id, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&pending), "not_approved");
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    let rule = c.convert(&id, USER_TOKEN).await.unwrap().rule_id;
    assert_eq!(c.convert(&id, USER_TOKEN).await.unwrap().rule_id, rule);
    let fresh = c.seed.request();
    assert_eq!(c.propose(&fresh).await.outcome(), Outcome::Allow);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn always_ask_approvals_are_not_convertible() {
    let Some(c) = setup(GrantMode::Allow).await else {
        return;
    };
    c.seed.add_rule("allow", true).await;
    let (_, id, hash) = c.ask().await;
    c.decide((&id, &hash), true, USER_TOKEN).await.unwrap();
    let err = c.convert(&id, USER_TOKEN).await.unwrap_err();
    assert_eq!(fail_reason(&err), "not_convertible");
    c.seed.cleanup().await;
}
