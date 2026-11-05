//! Approval signal re-delivery sweep (DB-gated, fake clients).
//!
//! The sweep reads across all users, so tests share one lock and judge only their own tasks.
// Handlers return `Result<_, tonic::Status>`; that shape is fixed by tonic.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{DecideApprovalRequest, GrantMode, Outcome};
use policy_guard::api::{decide_approval, propose_action, resignal_once};
use policy_guard::store::Store;
use tokio::sync::{Mutex, MutexGuard};

const USER_TOKEN: &str = "sub-user";

static SWEEP_LOCK: Mutex<()> = Mutex::const_new(());

struct Ctx {
    seed: Seed,
    h: Harness,
    _lock: MutexGuard<'static, ()>,
}

async fn setup() -> Option<Ctx> {
    let pool = connect().await?;
    let lock = SWEEP_LOCK.lock().await;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    *h.principals.grant_mode.lock().unwrap() = GrantMode::Approve;
    h.users.link(USER_TOKEN, &seed.user);
    Some(Ctx {
        seed,
        h,
        _lock: lock,
    })
}

impl Ctx {
    /// Proposes a fresh request and returns its pending approval id.
    async fn ask(&self, seed: &Seed) -> String {
        let out = propose_action(&self.h.deps, &seed.agent, seed.request())
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Ask);
        out.approval_id
    }

    /// Approves `id` while the signal channel is down: committed, signal not delivered.
    async fn decide_unsignalled(&self, seed: &Seed, id: &str) {
        self.h.signals.fail.store(true, Ordering::SeqCst);
        let mut tx = seed.tx().await;
        let (hash,): (String,) =
            sqlx::query_as("SELECT encode(action_hash, 'hex') FROM policy.approval WHERE id = $1")
                .bind(id)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        tx.rollback().await.unwrap();
        decide_approval(
            &self.h.deps,
            DecideApprovalRequest {
                approval_id: id.into(),
                approve: true,
                action_hash: hash,
                user_oidc_token: USER_TOKEN.into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        self.h.signals.fail.store(false, Ordering::SeqCst);
        assert!(self.h.signals.sent.lock().unwrap().is_empty());
    }

    /// Moves the decision out of the DB function's grace window.
    async fn backdate(seed: &Seed, id: &str) {
        seed.exec(
            "UPDATE policy.approval SET decided_at = now() - interval '1 minute' \
             WHERE id = $1::text",
            id,
        )
        .await;
    }

    /// Runs one sweep; returns the signals it sent for `task`.
    async fn sweep_for(&self, task: &str) -> Vec<(String, String, bool)> {
        self.h.signals.sent.lock().unwrap().clear();
        resignal_once(&self.h.deps).await.unwrap();
        let sent = self.h.signals.sent.lock().unwrap();
        sent.iter().filter(|s| s.0 == task).cloned().collect()
    }

    async fn signalled(seed: &Seed, id: &str) -> bool {
        let mut tx = seed.tx().await;
        let (v,): (bool,) = sqlx::query_as(
            "SELECT signalled_at IS NOT NULL FROM policy.approval WHERE id = $1::text",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        v
    }
}

#[tokio::test]
async fn failed_signal_is_redelivered_once_then_left_alone() {
    let Some(c) = setup().await else { return };
    let id = c.ask(&c.seed).await;
    c.decide_unsignalled(&c.seed, &id).await;
    Ctx::backdate(&c.seed, &id).await;
    assert!(!Ctx::signalled(&c.seed, &id).await);

    let first = c.sweep_for(&c.seed.task).await;
    assert_eq!(first, vec![(c.seed.task.clone(), id.clone(), true)]);
    assert!(Ctx::signalled(&c.seed, &id).await);
    assert_eq!(c.sweep_for(&c.seed.task).await.len(), 0);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn failing_signal_stays_unsignalled_for_the_next_sweep() {
    let Some(c) = setup().await else { return };
    let id = c.ask(&c.seed).await;
    c.decide_unsignalled(&c.seed, &id).await;
    Ctx::backdate(&c.seed, &id).await;

    c.h.signals.fail.store(true, Ordering::SeqCst);
    assert_eq!(c.sweep_for(&c.seed.task).await.len(), 0);
    assert!(!Ctx::signalled(&c.seed, &id).await);
    c.h.signals.fail.store(false, Ordering::SeqCst);
    assert_eq!(c.sweep_for(&c.seed.task).await.len(), 1);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn decision_inside_the_grace_window_is_skipped() {
    let Some(c) = setup().await else { return };
    let id = c.ask(&c.seed).await;
    c.decide_unsignalled(&c.seed, &id).await;

    assert_eq!(c.sweep_for(&c.seed.task).await.len(), 0);
    assert!(!Ctx::signalled(&c.seed, &id).await);
    c.seed.cleanup().await;
}

#[tokio::test]
async fn pending_expired_and_consumed_approvals_are_skipped() {
    let Some(c) = setup().await else { return };
    let pending = c.ask(&c.seed).await;
    let expired = c.ask(&c.seed.sibling().await).await;
    let consumed = c.ask(&c.seed.sibling().await).await;
    for id in [&expired, &consumed] {
        c.decide_unsignalled(&c.seed, id).await;
        Ctx::backdate(&c.seed, id).await;
    }
    c.seed
        .exec(
            "UPDATE policy.approval SET expires_at = now() - interval '1 second' \
             WHERE id = $1::text",
            &expired,
        )
        .await;
    c.seed
        .exec(
            "UPDATE policy.approval SET status = 'consumed', consumed_at = now() \
             WHERE id = $1::text",
            &consumed,
        )
        .await;

    c.h.signals.sent.lock().unwrap().clear();
    resignal_once(&c.h.deps).await.unwrap();
    let sent = c.h.signals.sent.lock().unwrap().clone();
    for id in [&pending, &expired, &consumed] {
        assert!(sent.iter().all(|s| &s.1 != id), "{id} must be skipped");
    }
    c.seed.cleanup().await;
}

#[tokio::test]
async fn another_users_approval_is_found_and_marked() {
    let Some(c) = setup().await else { return };
    let other = Seed::new(c.seed.pool.clone()).await;
    c.h.users.link("sub-other", &other.user);
    let id = c.ask(&other).await;
    let mut tx = other.tx().await;
    sqlx::query("UPDATE policy.approval SET status = 'denied', decided_at = now() - interval '1 minute' WHERE id = $1::text")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let sent = c.sweep_for(&other.task).await;
    assert_eq!(sent, vec![(other.task.clone(), id.clone(), false)]);
    assert!(Ctx::signalled(&other, &id).await);
    other.cleanup().await;
    c.seed.cleanup().await;
}
