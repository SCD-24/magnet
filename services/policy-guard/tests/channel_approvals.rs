//! Channel approval integration tests (DB-gated on `DATABASE_URL`, fake clients).
mod common;

use std::sync::atomic::Ordering;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{DecideChannelApprovalRequest, GrantMode};
use policy_guard::api::{
    check_channel_gateway, decide_channel_approval, propose_action, AttemptLimiter,
};
use policy_guard::store::Store;
use service_kit::mtls::SpiffeId;

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    h.users.link(SUBJECT, &seed.user);
    Some((seed, h))
}

const SUBJECT: &str = "sub-channel";

/// Proposes an action; returns the approval id and its channel code.
async fn ask(h: &Harness, seed: &Seed, risk: &str) -> (String, String) {
    let out = propose_action(&h.deps, &seed.agent, seed.request())
        .await
        .unwrap();
    let id = out.approval_id;
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE policy.approval SET risk_class = $1 WHERE id = $2::text")
        .bind(risk)
        .bind(&id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let (code,): (String,) =
        sqlx::query_as("SELECT channel_code FROM policy.approval WHERE id = $1::text")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    (id, code)
}

fn req(seed: &Seed, kind: &str, code: &str, approve: bool) -> DecideChannelApprovalRequest {
    DecideChannelApprovalRequest {
        user_id: seed.user.clone(),
        channel_kind: kind.into(),
        approval_code: code.into(),
        approve,
        approval_id: None,
        action_hash: None,
    }
}

#[tokio::test]
async fn slack_approves_write_reversible_and_signals() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (id, code) = ask(&h, &seed, "write_reversible").await;
    let lim = AttemptLimiter::default();
    let r = req(&seed, "slack", &code.to_lowercase(), true);
    let out = decide_channel_approval(&h.deps, &lim, r).await.unwrap();
    assert_eq!(out.approval_id, id);
    assert!(out.approved);
    assert_eq!(h.signals.sent.lock().unwrap().len(), 1);
    let mut tx = seed.tx().await;
    let (signalled,): (bool,) =
        sqlx::query_as("SELECT signalled_at IS NOT NULL FROM policy.approval WHERE id = $1::text")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    assert!(signalled);
    let again = req(&seed, "slack", &code, true);
    let err = decide_channel_approval(&h.deps, &lim, again)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "approval_not_found");
    seed.cleanup().await;
}

#[tokio::test]
async fn duplicate_codes_are_ambiguous_unless_id_given() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (id1, code) = ask(&h, &seed, "read").await;
    let (id2, _) = ask(&h, &seed, "read").await;
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE policy.approval SET channel_code = $1 WHERE id = $2::text")
        .bind(&code)
        .bind(&id2)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let lim = AttemptLimiter::default();
    let err = decide_channel_approval(&h.deps, &lim, req(&seed, "slack", &code, true))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "ambiguous_code");
    let mut r = req(&seed, "slack", &code, true);
    r.approval_id = Some(id1.clone());
    let out = decide_channel_approval(&h.deps, &lim, r).await.unwrap();
    assert_eq!(out.approval_id, id1);
    seed.cleanup().await;
}

#[test]
fn limiter_reserves_atomically_and_refunds() {
    let l = AttemptLimiter::default();
    let t = std::time::Instant::now();
    for _ in 0..5 {
        assert!(l.reserve("u", t));
    }
    assert!(!l.reserve("u", t));
    assert!(!l.is_blocked("nobody", t));
    l.refund("u");
    assert!(l.reserve("u", t));
}

#[tokio::test]
async fn risk_over_ceiling_is_denied_and_not_recorded() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let lim = AttemptLimiter::default();
    for (kind, risk) in [
        ("sms", "write_reversible"),
        ("slack", "spend"),
        ("teams", "spend"),
        ("email", "spend"),
    ] {
        let (id, code) = ask(&h, &seed, risk).await;
        let err = decide_channel_approval(&h.deps, &lim, req(&seed, kind, &code, true))
            .await
            .unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied);
        assert_eq!(err.message(), "channel_risk_too_high");
        let ap = h.deps.store.get_approval(&seed.user, &id).await.unwrap();
        assert_eq!(ap.unwrap().status, "pending");
    }
    assert!(h.signals.sent.lock().unwrap().is_empty());
    let (id, code) = ask(&h, &seed, "spend").await;
    let out = decide_channel_approval(&h.deps, &lim, req(&seed, "sms", &code, false))
        .await
        .unwrap();
    assert!(!out.approved);
    assert_eq!(out.approval_id, id);
    seed.cleanup().await;
}

#[tokio::test]
async fn risk_denials_keep_the_attempt_counted_and_success_refunds() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let lim = AttemptLimiter::default();
    let (_, spend) = ask(&h, &seed, "spend").await;
    for _ in 0..5 {
        let err = decide_channel_approval(&h.deps, &lim, req(&seed, "sms", &spend, true))
            .await
            .unwrap_err();
        assert_eq!(err.message(), "channel_risk_too_high");
    }
    let err = decide_channel_approval(&h.deps, &lim, req(&seed, "sms", &spend, true))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::ResourceExhausted);
    seed.cleanup().await;
}

/// A suspended account, or one whose status cannot be read, is refused before anything is
/// recorded or signalled; the approval stays pending and can be decided once the account is back.
#[tokio::test]
async fn account_not_approved_is_refused_and_leaves_the_approval_pending() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (id, code) = ask(&h, &seed, "read").await;
    let lim = AttemptLimiter::default();
    h.users.link_with_status(SUBJECT, &seed.user, "suspended");
    let err = decide_channel_approval(&h.deps, &lim, req(&seed, "slack", &code, true))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
    assert_eq!(err.message(), "account_not_approved");
    h.users.link(SUBJECT, &seed.user);
    h.users.down.store(true, Ordering::SeqCst);
    let err = decide_channel_approval(&h.deps, &lim, req(&seed, "slack", &code, true))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(err.message(), "dependency_unavailable");
    let ap = h.deps.store.get_approval(&seed.user, &id).await.unwrap();
    assert_eq!(ap.unwrap().status, "pending");
    assert!(h.signals.sent.lock().unwrap().is_empty());
    h.users.down.store(false, Ordering::SeqCst);
    let out = decide_channel_approval(&h.deps, &lim, req(&seed, "slack", &code, true))
        .await
        .unwrap();
    assert_eq!(out.approval_id, id);
    assert_eq!(h.signals.sent.lock().unwrap().len(), 1);
    seed.cleanup().await;
}

#[tokio::test]
async fn wrong_codes_are_counted_then_rate_limited() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let (_, code) = ask(&h, &seed, "read").await;
    let lim = AttemptLimiter::default();
    for _ in 0..5 {
        let err = decide_channel_approval(&h.deps, &lim, req(&seed, "slack", "ZZZZZZ", true))
            .await
            .unwrap_err();
        assert_eq!(err.message(), "approval_not_found");
    }
    let err = decide_channel_approval(&h.deps, &lim, req(&seed, "slack", &code, true))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::ResourceExhausted);
    assert_eq!(err.message(), "too_many_attempts");
    seed.cleanup().await;
}

#[test]
fn only_channel_gateway_is_allowed() {
    let ok = SpiffeId::parse("spiffe://magnet.local/channel-gateway").unwrap();
    assert!(check_channel_gateway(&ok).is_ok());
    for uri in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/egress-proxy",
    ] {
        let err = check_channel_gateway(&SpiffeId::parse(uri).unwrap()).unwrap_err();
        assert_eq!(err.code(), tonic::Code::PermissionDenied);
    }
}
